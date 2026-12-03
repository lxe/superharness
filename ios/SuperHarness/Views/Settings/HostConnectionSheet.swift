import SwiftUI

/// The Settings sheet. It lists the machines this phone is paired with and mirrors what the
/// desktop app lets you set: nothing here is a phone-only switch for something the desktop
/// controls, and host internals are not shown.
///
/// Layout follows the rest of the app: a quiet section title, then one raised card per section.
/// Every row uses the same icon column, so icons, labels and dividers line up across cards.
public struct HostConnectionSheet: View {
    @Bindable var store: AppStore
    @Environment(\.dismiss) private var dismiss

    @State private var isTesting: Bool = false
    @State private var isApplyingDemoMode: Bool = false
    @State private var machinePendingUnpair: PairedMachine?
    @State private var isPairingSheetPresented: Bool = false
    @State private var testResult: ConnectionTestResult?
    @State private var isSendingTestPush: Bool = false
    @State private var testPushFeedback: String?
    @State private var showDesignCatalog: Bool = false

    public init(store: AppStore) {
        self.store = store
    }

    /// Width of the leading icon column and the gap after it. Dividers start at the label.
    private static let iconColumn = SHCardMetrics.iconColumn
    private static let iconGap = SHCardMetrics.iconGap
    fileprivate static let rowInset = SHCardMetrics.rowInset
    private static var labelInset: CGFloat { SHCardMetrics.labelInset }

    /// Settings opens on four categories, like the iOS Settings app; each opens its own page.
    enum SettingsCategory: String, CaseIterable, Identifiable, Hashable {
        case connections, harnesses, appearance, general
        var id: String { rawValue }
        var title: String {
            switch self {
            case .connections: return "Connections"
            case .harnesses: return "Harnesses"
            case .appearance: return "Appearance"
            case .general: return "General"
            }
        }
        var icon: String {
            switch self {
            case .connections: return "desktopcomputer"
            case .harnesses: return "square.stack.3d.up"
            case .appearance: return "textformat.size"
            case .general: return "gearshape"
            }
        }
        var summary: String {
            switch self {
            case .connections: return "Paired machines, voice dictation"
            case .harnesses: return "Enable harnesses, updates, thinking effort"
            case .appearance: return "Chat and list text size, spacing, previews"
            case .general: return "Notifications, demo mode, developer"
            }
        }
    }

    private func pageLayout<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 26) { content() }
            .padding(.horizontal, 16)
            .padding(.top, 12)
            .padding(.bottom, 32)
            .frame(maxWidth: 640)
            .frame(maxWidth: .infinity)
    }

    @ViewBuilder
    private func page(_ category: SettingsCategory) -> some View {
        pageLayout {
            switch category {
            case .connections:
                machinesSection
                if store.connectionMode == .live && !store.machines.isEmpty {
                    dictationSection
                }
            case .harnesses:
                harnessSection
                reasoningSection
            case .appearance:
                appearanceSection
                listAppearanceSection
            case .general:
                notificationSection
                developerSection
            }
        }
    }

    private var categoryList: some View {
        VStack(spacing: 0) {
            ForEach(Array(SettingsCategory.allCases.enumerated()), id: \.element) { index, category in
                if index > 0 { divider }
                NavigationLink(value: category) {
                    row(icon: category.icon, title: category.title, detail: category.summary) {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(SHColor.inkFaint)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("settings.category.\(category.rawValue)")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .shRaisedSurface(SHColor.surfaceSubtle, cornerRadius: SHRadius.lg, elevation: .card)
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                pageLayout {
                    // Before pairing only the developer options are relevant.
                    if store.needsPairing {
                        developerSection
                    } else {
                        categoryList
                    }
                }
            }
            .navigationDestination(for: SettingsCategory.self) { category in
                ScrollView { page(category) }
                    .background(SHColor.surfaceCanvas)
                    .navigationTitle(category.title)
                    .navigationBarTitleDisplayMode(.inline)
            }
            .background(SHColor.surfaceCanvas)
            .tint(SHColor.inkPrimary)
            .sheet(isPresented: $showDesignCatalog) {
                DesignSystemCatalogView()
            }
            .sheet(isPresented: $isPairingSheetPresented) {
                PairingView(store: store, isAdditional: true)
                    .presentationDetents([.large])
                    .presentationDragIndicator(.visible)
            }
            // A finished pairing changes the machine being shown: close the pairing sheet.
            .onChange(of: store.activeMachineId) { _, _ in
                isPairingSheetPresented = false
                testResult = nil
            }
            // Clear stale test banners whenever live health transitions into a contradicting state.
            .onChange(of: store.connectionHealth) { _, nextHealth in
                guard !isTesting, let result = testResult, store.connectionMode == .live else { return }
                if (result.ok && nextHealth != .connected) || (!result.ok && nextHealth == .connected) {
                    testResult = nil
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .fontWeight(.semibold)
                        .accessibilityIdentifier("settings.done")
                }
            }
            .confirmationDialog(
                "Unpair from \(machinePendingUnpair?.displayName ?? "this machine")?",
                isPresented: Binding(get: { machinePendingUnpair != nil }, set: { if !$0 { machinePendingUnpair = nil } }),
                titleVisibility: .visible,
                presenting: machinePendingUnpair
            ) { machine in
                Button("Unpair", role: .destructive) {
                    Task { await store.unpairMachine(machine.id) }
                }
                Button("Cancel", role: .cancel) {}
            } message: { _ in
                Text("This phone forgets the machine. To use it again, pair from Settings → Mobile in Superharness on that machine.")
            }
        }
    }

    // MARK: - Machines

    private var machinesSection: some View {
        section("Machines") {
            if store.machines.isEmpty {
                // A connection without a machine entry: the demo, or a preview.
                row(icon: "desktopcomputer", title: store.pairedHostName.isEmpty ? "Desktop" : store.pairedHostName,
                    detail: store.connectionMode == .demo ? "Demo mode is on" : nil) { EmptyView() }
                    .accessibilityIdentifier("settings.desktop")
            }
            ForEach(Array(store.machines.enumerated()), id: \.element.id) { index, machine in
                if index > 0 { divider }
                machineRow(machine)
            }
            divider
            Button {
                isPairingSheetPresented = true
            } label: {
                HStack(spacing: Self.iconGap) {
                    Image("GlyphComputerPlus")
                        .renderingMode(.template)
                        .resizable()
                        .scaledToFit()
                        .frame(width: 19, height: 19)
                        .foregroundStyle(SHColor.inkSecondary)
                        .frame(width: Self.iconColumn, height: Self.iconColumn)
                    Text("Pair")
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(SHColor.inkPrimary)
                    Spacer(minLength: 8)
                }
                .modifier(RowPadding())
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("settings.pairAnother")
        }
    }

    private func machineRow(_ machine: PairedMachine) -> some View {
        let isActive = machine.id == store.activeMachineId
        let status: String? = {
            guard isActive else { return nil }
            if store.connectionMode == .demo { return "Demo" }
            return store.connectionHealth.label
        }()
        let resolved = Self.resolvedDetail(
            isActive: isActive,
            isTesting: isTesting,
            connectionMode: store.connectionMode,
            connectionHealth: store.connectionHealth,
            testResult: testResult,
            fallbackAddress: machine.address
        )
        let detail = resolved.text
        let detailColor = resolved.tint
        let transport = isActive ? store.activeTransport : machine.effectiveTransport
        let transportTint: Color = {
            switch transport {
            case .tailscale: return SHColor.accentPrimary
            case .tailcat: return SHColor.statusSuccess
            case .lan: return SHColor.inkSecondary
            }
        }()
        return HStack(spacing: 4) {
            Button {
                guard !isActive else { return }
                Task { await store.switchMachine(to: machine.id) }
            } label: {
                HStack(spacing: Self.iconGap) {
                    Image(systemName: machine.symbolName)
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(SHColor.inkSecondary)
                        .frame(width: Self.iconColumn, height: Self.iconColumn)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(machine.displayName)
                                .font(.system(size: 16, weight: .medium))
                                .foregroundStyle(SHColor.inkPrimary)
                                .lineLimit(1)
                            if store.connectionMode != .demo {
                                Text(transport == .lan ? "LAN · unencrypted" : transport.label)
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(transportTint)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(transportTint.opacity(0.16), in: Capsule())
                            }
                        }
                        Text(detail)
                            .font(SHTypography.caption)
                            .foregroundStyle(detailColor)
                            .lineLimit(2)
                    }
                    Spacer(minLength: 8)
                    if let status {
                        HStack(spacing: 5) {
                            Circle()
                                .fill(isActive && store.connectionHealth == .connected && store.connectionMode == .live
                                      ? SHColor.statusSuccess : SHColor.inkFaint)
                                .frame(width: 7, height: 7)
                            Text(status)
                                .font(SHTypography.caption.weight(.medium))
                                .foregroundStyle(SHColor.inkSecondary)
                        }
                    }
                }
                .frame(minHeight: SHCardMetrics.rowMinHeight)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(isActive ? .isSelected : [])
            .accessibilityIdentifier(isActive ? "settings.desktop" : "settings.machine.\(machine.id)")

            Menu {
                if !isActive {
                    Button {
                        Task { await store.switchMachine(to: machine.id) }
                    } label: {
                        Label("Switch to This Machine", systemImage: "arrow.left.arrow.right")
                    }
                } else if store.connectionMode == .live {
                    Button {
                        Task { await runConnectionTest() }
                    } label: {
                        Label("Test Connection", systemImage: "bolt.horizontal")
                    }
                }
                Button(role: .destructive) {
                    machinePendingUnpair = machine
                } label: {
                    Label("Unpair", systemImage: "xmark.circle")
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(SHColor.inkMuted)
                    .frame(width: 36, height: SHCardMetrics.rowMinHeight)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("\(machine.displayName) options")
            .accessibilityIdentifier("settings.machineMenu.\(machine.id)")
        }
        .padding(.leading, Self.rowInset)
        .padding(.trailing, 6)
        .padding(.vertical, SHCardMetrics.rowVerticalPadding)
    }

    /// Pure display policy for a machine row's detail line so it never contradicts the live
    /// connection status pill (e.g. green "Connected (...)" alongside "Offline").
    static func resolvedDetail(
        isActive: Bool,
        isTesting: Bool,
        connectionMode: ConnectionMode,
        connectionHealth: ConnectionHealth,
        testResult: ConnectionTestResult?,
        fallbackAddress: String
    ) -> (text: String, tint: Color) {
        if isActive, isTesting {
            return ("Testing…", SHColor.inkMuted)
        }
        if isActive, let result = testResult {
            let contradictsLiveHealth = connectionMode == .live && (
                (result.ok && connectionHealth != .connected) ||
                (!result.ok && connectionHealth == .connected)
            )
            if !contradictsLiveHealth {
                return (result.message, result.ok ? SHColor.statusSuccess : SHColor.statusDanger)
            }
        }
        return (fallbackAddress, SHColor.inkMuted)
    }

    // MARK: - Voice Dictation

    private var dictationSection: some View {
        let statusInfo = dictationDetailInfo
        return section("Voice Dictation") {
            Menu {
                Button {
                    Task { await store.setDictationMachine(nil) }
                } label: {
                    let activeSuffix = store.activeMachine.map { " (\($0.displayName))" } ?? ""
                    if store.dictationMachineId == nil {
                        Label("Active Machine\(activeSuffix)", systemImage: "checkmark")
                    } else {
                        Text("Active Machine\(activeSuffix)")
                    }
                }
                Divider()
                ForEach(store.machines) { machine in
                    Button {
                        Task { await store.setDictationMachine(machine.id) }
                    } label: {
                        if store.dictationMachineId == machine.id {
                            Label(machine.displayName, systemImage: "checkmark")
                        } else {
                            Text(machine.displayName)
                        }
                    }
                }
            } label: {
                row(
                    icon: "mic",
                    title: "Dictation Machine",
                    detail: statusInfo.text,
                    detailColor: statusInfo.tint
                ) {
                    HStack(spacing: 4) {
                        if store.isCheckingDictation {
                            SHActivityPulse(tint: SHColor.inkSecondary, size: 14)
                        } else {
                            Text(store.dictationMachineSelectionLabel)
                                .font(SHTypography.caption.weight(.medium))
                                .foregroundStyle(SHColor.inkSecondary)
                                .lineLimit(1)
                            Image(systemName: "chevron.up.chevron.down")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(SHColor.inkFaint)
                        }
                    }
                }
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("settings.dictationMachine")
            .task(id: "\(store.activeMachineId)|\(store.dictationMachineId ?? "")") {
                if store.dictationStatus == nil && !store.isCheckingDictation {
                    await store.refreshDictationStatus()
                }
            }
        }
    }

    private var dictationDetailInfo: (text: String, tint: Color) {
        if store.isCheckingDictation {
            return ("Checking…", SHColor.inkMuted)
        }
        if let reason = store.dictationUnavailableReason {
            return (reason, SHColor.statusWarning)
        }
        let targetName = store.dictationTargetMachine?.displayName ?? "desktop"
        if let status = store.dictationStatus, status.configured, status.healthy {
            let model = status.model?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let suffix = model.isEmpty ? "" : " · \(model)"
            return ("Ready on \(targetName)\(suffix)", SHColor.statusSuccess)
        }
        if store.isUsingDedicatedDictationMachine {
            return ("Always routes voice dictation to \(targetName)", SHColor.inkMuted)
        }
        return ("Follows the active machine", SHColor.inkMuted)
    }

    // MARK: - Chat Appearance

    private var appearanceSection: some View {
        section("Chat Appearance") {
            VStack(alignment: .leading, spacing: 16) {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Text Size")
                        .font(SHTypography.label)
                        .foregroundStyle(SHColor.inkSecondary)
                    SHChoiceBar(
                        options: ChatTextSize.allCases.map { ($0, $0 == .extraLarge ? "X-Large" : $0.label) },
                        selection: $store.chatTextSize
                    )
                    .accessibilityIdentifier("settings.chatTextSize")
                }
                VStack(alignment: .leading, spacing: 8) {
                    Text("Spacing")
                        .font(SHTypography.label)
                        .foregroundStyle(SHColor.inkSecondary)
                    SHChoiceBar(
                        options: ChatDensity.allCases.map { ($0, $0.label) },
                        selection: $store.chatDensity
                    )
                    .accessibilityIdentifier("settings.chatDensity")
                }
                // Live sample drawn with the chosen size and spacing.
                SHMarkdownView(
                    text: "The tests pass and the build is ready to install.\n\n- Chat text follows this size.\n- Lines and paragraphs follow this spacing.",
                    isUserBubble: false
                )
                .environment(\.shChatMetrics, store.chatMetrics)
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .shRecessedWell(cornerRadius: SHRadius.md)
                .accessibilityIdentifier("settings.chatPreview")
            }
            .padding(Self.rowInset)
        }
    }

    // MARK: - List Appearance

    private static let listSampleSession = UnifiedSession(
        id: "settings-list-sample",
        harness: .claudeCli,
        title: "Refactor the session store",
        preview: "Move session caching into one store and remove duplicate lookups",
        cwd: "/",
        status: .idle,
        updatedAt: (Date().timeIntervalSince1970 - 540) * 1000,
        lastUserText: "Move session caching into one store and remove duplicate lookups",
        summary: "Done: the list reads from one source",
        unread: false
    )

    private var listAppearanceSection: some View {
        section("List Appearance") {
            VStack(alignment: .leading, spacing: 16) {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Text Size")
                        .font(SHTypography.label)
                        .foregroundStyle(SHColor.inkSecondary)
                    SHChoiceBar(
                        options: ChatTextSize.allCases.map { ($0, $0 == .extraLarge ? "X-Large" : $0.label) },
                        selection: $store.listTextSize
                    )
                    .accessibilityIdentifier("settings.listTextSize")
                }
                Toggle(isOn: $store.showSummaryPreviews) {
                    SHCardRowLabel(
                        title: "Summary Previews",
                        detail: "Show one-line AI summaries instead of your last message"
                    )
                }
                .tint(SHColor.toggleOn)
                .accessibilityIdentifier("settings.showSummaryPreviews")
                // Live sample row drawn at the chosen size and summary preference.
                SessionListRow(
                    session: Self.listSampleSession,
                    isBusy: false,
                    isPinned: true,
                    showSummaryPreviews: store.showSummaryPreviews
                )
                    .environment(\.shListTextScale, store.listTextSize.scale)
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .shRecessedWell(cornerRadius: SHRadius.md)
                    .accessibilityIdentifier("settings.listPreview")
            }
            .padding(Self.rowInset)
        }
    }

    // MARK: - Harnesses

    /// The desktop's own "Enable <harness>" switches (settings.enabledHarnesses).
    private var harnessSection: some View {
        section("Harnesses") {
            ForEach(Array(store.harnessOrder.enumerated()), id: \.element) { index, group in
                let detection = store.harnesses.first { $0.id == group }
                if index > 0 { divider }
                Toggle(isOn: Binding(
                    get: { store.isHarnessEnabled(group) },
                    set: { enabled in Task { await store.setHarnessEnabled(group, enabled: enabled) } }
                )) {
                    HStack(spacing: Self.iconGap) {
                        HarnessLogoView(group: group, size: 19)
                            .frame(width: Self.iconColumn, height: Self.iconColumn)
                        rowLabel(
                            group.title,
                            detail: {
                                guard let detection else { return nil }
                                if store.isHarnessEnabled(group), detection.installed, detection.auth?.loggedIn == false {
                                    let host = store.pairedHostName.isEmpty ? "desktop" : store.pairedHostName
                                    return "Sign in required on \(host)"
                                }
                                return "\(detection.activeSessionCount) active · \(detection.totalSessionCount) total"
                            }()
                        )
                    }
                }
                .tint(SHColor.toggleOn)
                .modifier(RowPadding())
                .accessibilityIdentifier("settings.harness.\(group.rawValue)")
                // The harness's update, if it has one: version change, Update button, progress.
                if HarnessUpdateRow.content(info: detection?.update, job: store.harnessUpdateJobs[group]) != .none {
                    HarnessUpdateRow(store: store, group: group)
                        .padding(.leading, Self.labelInset)
                        .padding(.trailing, Self.rowInset)
                        .padding(.bottom, 14)
                }
            }
        }
    }

    // MARK: - Thinking Effort

    private var reasoningSection: some View {
        section("Thinking Effort") {
            Toggle(isOn: $store.allowExtremeReasoning) {
                iconLabel(
                    icon: "brain",
                    title: "Max and Ultra Effort",
                    detail: store.allowExtremeReasoning ? "Offered in the effort menu" : "Hidden from the effort menu"
                )
            }
            .tint(SHColor.toggleOn)
            .modifier(RowPadding())
            .accessibilityIdentifier("settings.extremeReasoning")
        }
    }

    // MARK: - Notifications

    private var notificationSection: some View {
        section("Notifications") {
            Toggle(isOn: Binding(
                get: { store.pushNotificationsEnabled },
                set: { store.setPushNotificationsEnabled($0) }
            )) {
                iconLabel(icon: "bell", title: "Push Alerts", detail: PushNotificationCoordinator.shared.lastRegistrationStatus)
            }
            .tint(SHColor.toggleOn)
            .modifier(RowPadding())

            divider

            Toggle(isOn: Binding(
                get: { store.appIconBadgeEnabled },
                set: { store.setAppIconBadgeEnabled($0) }
            )) {
                iconLabel(
                    icon: "app.badge",
                    title: "App Icon Badge",
                    detail: store.appIconBadgeEnabled
                        ? (store.unreadSessionCount > 0 ? "\(store.unreadSessionCount) unread" : "Shows unread session count")
                        : "Off"
                )
            }
            .tint(SHColor.toggleOn)
            .modifier(RowPadding())
            .accessibilityIdentifier("settings.appIconBadge")

            divider

            Toggle(isOn: Binding(
                get: { store.liveActivitiesEnabled },
                set: { store.setLiveActivitiesEnabled($0) }
            )) {
                iconLabel(
                    icon: "platter.filled.top.iphone",
                    title: "Live Activities",
                    detail: liveActivitiesDetail,
                    detailColor: (store.liveActivitiesEnabled && !LiveActivityManager.shared.areSystemActivitiesEnabled)
                        ? SHColor.statusWarning
                        : SHColor.inkMuted
                )
            }
            .tint(SHColor.toggleOn)
            .modifier(RowPadding())
            .accessibilityIdentifier("settings.liveActivities")

            divider

            Button {
                Task {
                    isSendingTestPush = true
                    let ok = await store.sendTestPushNotification()
                    isSendingTestPush = false
                    testPushFeedback = ok ? "Test alert sent" : "The test alert could not be sent"
                }
            } label: {
                row(icon: "bell.badge", title: "Send Test Alert", detail: testPushFeedback) {
                    if isSendingTestPush {
                        SHActivityPulse(tint: SHColor.inkSecondary, size: 16)
                    }
                }
            }
            .buttonStyle(.plain)
            .disabled(isSendingTestPush || store.connectionMode != .live)
            .opacity(store.connectionMode != .live ? 0.45 : 1)
        }
    }

    // MARK: - Developer

    private var developerSection: some View {
        section("Developer") {
            Toggle(isOn: Binding(
                get: { store.connectionMode == .demo },
                set: { enabled in
                    isApplyingDemoMode = true
                    Task {
                        await store.setDemoMode(enabled)
                        isApplyingDemoMode = false
                    }
                }
            )) {
                iconLabel(icon: "play.rectangle", title: "Demo Mode", detail: "Sample sessions")
            }
            .tint(SHColor.toggleOn)
            .disabled(isApplyingDemoMode)
            .modifier(RowPadding())
            .accessibilityIdentifier("settings.demoMode")

            divider

            Button {
                showDesignCatalog = true
            } label: {
                row(icon: "square.grid.2x2", title: "Design System Catalog") {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(SHColor.inkFaint)
                }
            }
            .buttonStyle(.plain)
        }
    }

    // MARK: - Building blocks (thin names for the shared card pieces)

    private func section<Content: View>(_ title: String, @ViewBuilder content: @escaping () -> Content) -> some View {
        SHSectionCard(title, content: content)
    }

    private var divider: some View { SHCardDivider() }

    private typealias RowPadding = SHCardRowPadding

    private func rowLabel(_ title: String, detail: String?, tint: Color = SHColor.inkPrimary, detailColor: Color = SHColor.inkMuted) -> some View {
        SHCardRowLabel(title: title, detail: detail, tint: tint, detailColor: detailColor)
    }

    private func iconLabel(icon: String, title: String, detail: String? = nil, tint: Color = SHColor.inkPrimary, detailColor: Color = SHColor.inkMuted) -> some View {
        SHCardIconLabel(icon: icon, title: title, detail: detail, tint: tint, detailColor: detailColor)
    }

    private func row<Trailing: View>(
        icon: String,
        title: String,
        detail: String? = nil,
        tint: Color = SHColor.inkPrimary,
        detailColor: Color = SHColor.inkMuted,
        @ViewBuilder trailing: @escaping () -> Trailing
    ) -> some View {
        SHCardRow(icon: icon, title: title, detail: detail, tint: tint, detailColor: detailColor, trailing: trailing)
    }

    private var liveActivitiesDetail: String {
        guard store.liveActivitiesEnabled else { return "Off" }
        if !LiveActivityManager.shared.areSystemActivitiesEnabled {
            return "Disabled in iOS Settings"
        }
        return "Shows working agents & questions on Lock Screen"
    }

    private func runConnectionTest() async {
        isTesting = true
        defer { isTesting = false }
        testResult = await store.testActiveConnection()
    }
}
