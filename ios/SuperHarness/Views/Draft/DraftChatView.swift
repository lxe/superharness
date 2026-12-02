import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Per-harness project filtering helper (falls back to all projects only if empty).
public enum DraftProjectFilter {
    public static func projects(for group: HarnessGroup, in catalog: HarnessCatalog?) -> [HarnessProjectOption] {
        guard let all = catalog?.projects, !all.isEmpty else { return [] }
        let matched = all.filter { $0.harnesses.contains(group) }
        return matched.isEmpty ? all : matched
    }
}

/// New Chat page pushed onto the main navigation stack (or shown in iPad's detail column).
///
/// The page itself is the setup surface: pick the harness (and project) from the cards, while
/// the bottom dock renders the exact same `ComposerView` used by live chat threads — sharing
/// dictation, send-while-dictating finalization, media/file attachments, clipboard paste, and
/// the coalesced Model + Thinking slider popover.
/// Text, attachments and the chosen setup live in `AppStore`, so leaving the page (back button or
/// swipe) never discards them; they are cleared only after the session has been started.
public struct DraftChatView: View {
    @Bindable var store: AppStore
    public let initialHarness: StartHarnessKind
    public let onSessionCreated: (String) -> Void

    @State private var isStarting: Bool = false
    @State private var didApplyInitialHarness: Bool = false
    @State private var openingLoginFor: HarnessGroup? = nil
    @State private var loginLaunchMessage: String? = nil

    public init(
        store: AppStore,
        initialHarness: StartHarnessKind = .antigravity,
        onSessionCreated: @escaping (String) -> Void
    ) {
        self.store = store
        self.initialHarness = initialHarness
        self.onSessionCreated = onSessionCreated
    }

    // MARK: - Draft state (owned by the store so it survives navigation)

    private var draftKey: String { AppStore.newThreadDraftKey }
    private var selectedHarness: StartHarnessKind { store.newThreadConfig.harness }
    private var selectedModelId: String { store.newThreadConfig.modelId }
    private var selectedReasoning: String { store.newThreadConfig.reasoning }
    private var selectedProjectPath: String { store.newThreadConfig.projectPath }
    private var attachments: [ImageAttachment] { store.draftAttachments[draftKey] ?? [] }

    private var promptText: Binding<String> {
        Binding(
            get: { store.draftInputs[draftKey] ?? "" },
            set: { store.draftInputs[draftKey] = $0 }
        )
    }

    private var pickableHarnesses: [StartHarnessKind] {
        store.pickableStartHarnesses
    }

    private var hasStartableHarness: Bool {
        !pickableHarnesses.isEmpty
    }

    private var availableProjects: [HarnessProjectOption] {
        let filtered = DraftProjectFilter.projects(for: selectedHarness.harnessGroup, in: store.catalog)
        let current = selectedProjectPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !current.isEmpty, !filtered.contains(where: { $0.path == current }) else {
            return filtered
        }
        // Keep a project pre-selected from the Projects list visible even when switching to a
        // harness that hasn't opened a thread in that directory yet.
        let custom = HarnessProjectOption(
            name: projectDisplayName,
            path: current,
            harnesses: [selectedHarness.harnessGroup]
        )
        return [custom] + filtered
    }

    private var availableModels: [HarnessModelOption] {
        store.catalog?.models(for: selectedHarness.harnessGroup) ?? []
    }

    private var currentModel: HarnessModelOption? {
        if !selectedModelId.isEmpty,
           let match = availableModels.first(where: { $0.matches(selectedModelId) }) {
            return match
        }
        return availableModels.first(where: { $0.isDefault == true }) ?? availableModels.first
    }

    private var reasoningLevels: [String] {
        ReasoningEffortPolicy.offered(
            currentModel?.reasoningLevels ?? [],
            allowExtreme: store.allowExtremeReasoning,
            keeping: selectedReasoning.isEmpty ? nil : selectedReasoning
        )
    }

    private var projectDisplayName: String {
        if let match = store.catalog?.projects.first(where: { $0.path == selectedProjectPath }) {
            return match.name
        }
        let trimmed = selectedProjectPath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if trimmed.isEmpty || trimmed == "~" { return "Workspace" }
        return (trimmed as NSString).lastPathComponent
    }

    public var body: some View {
        GeometryReader { viewport in
            ScrollView {
                // The hero is centred in whatever height the cards leave free, and the cards
                // sit just above the composer, within reach of the thumb.
                VStack(spacing: SHSpacing.md) {
                    Spacer(minLength: SHSpacing.lg)
                    hero
                    Spacer(minLength: SHSpacing.lg)
                    if hasStartableHarness {
                        harnessGrid
                        optionsCard
                    }
                    if !store.harnessesNeedingLogin.isEmpty {
                        needsLoginCard
                    }
                }
                .padding(.horizontal, SHSpacing.lg)
                .padding(.vertical, SHSpacing.md)
                .frame(minHeight: viewport.size.height)
            }
            .defaultScrollAnchor(.bottom)
        }
        .scrollDismissesKeyboard(.interactively)
        .background { SHColor.surfaceCanvas.ignoresSafeArea(.all) }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if hasStartableHarness {
                VStack(spacing: SHSpacing.sm) {
                    // Why the new session did not start, shown where it was being started.
                    if let notice = store.sessionNotices[AppStore.newThreadDraftKey] {
                        SessionNoticeRow(notice: notice) { store.dismissSessionNotice(for: AppStore.newThreadDraftKey) }
                    }
                    ComposerView(
                        harness: selectedHarness.kind,
                        model: selectedModelId.isEmpty ? currentModel?.id : selectedModelId,
                        reasoningEffort: selectedReasoning.isEmpty ? nil : selectedReasoning,
                        placeholder: "Message \(Self.cardTitle(selectedHarness))…",
                        allowsQueueMenu: false,
                        modelMenuIdentifier: "draft.model",
                        text: promptText,
                        attachments: attachments,
                        uploadingAttachmentIds: store.uploadingAttachmentIds,
                        availableModels: availableModels,
                        reasoningLevels: reasoningLevels,
                        harnessDefaultEffort: store.catalog?.defaultReasoning(for: selectedHarness.harnessGroup),
                        isSending: isStarting,
                        isStreaming: false,
                        isAgentBusy: false,
                        onPickPhotoData: { data, filename in
                            Task { await store.addAttachment(for: draftKey, jpegData: data, filename: filename) }
                        },
                        onPickFileData: { data, mimeType, filename, previewData in
                            Task {
                                await store.addFileAttachment(
                                    for: draftKey,
                                    data: data,
                                    mimeType: mimeType,
                                    filename: filename,
                                    previewImageData: previewData
                                )
                            }
                        },
                        dictationUnavailableReason: store.dictationUnavailableReason,
                        onRemoveAttachment: { attId in
                            store.removeAttachment(for: draftKey, attachmentId: attId)
                        },
                        onTapAttachment: { att in
                            store.lightboxPayload = LightboxPayload(
                                title: att.name,
                                dataUrl: att.previewDataUrl,
                                path: att.path
                            )
                        },
                        onSelectModel: { modelOption in
                            let resolved = ComposerView.resolveModelSelection(
                                picked: modelOption,
                                currentEffort: selectedReasoning.isEmpty ? nil : selectedReasoning,
                                availableModels: availableModels,
                                allowExtreme: store.allowExtremeReasoning,
                                harnessDefault: store.catalog?.defaultReasoning(for: selectedHarness.harnessGroup),
                                preferHarnessDefault: selectedHarness.harnessGroup != .antigravity
                            )
                            store.newThreadConfig.modelId = resolved.modelId
                            store.newThreadConfig.reasoning = resolved.effort ?? ""
                        },
                        onSelectReasoningEffort: { effort in
                            let resolved = ComposerView.resolveEffortSelection(
                                effort: effort,
                                currentModel: selectedModelId.isEmpty ? currentModel?.id : selectedModelId,
                                availableModels: availableModels
                            )
                            if let nextModel = resolved.modelId {
                                store.newThreadConfig.modelId = nextModel
                            }
                            store.newThreadConfig.reasoning = resolved.effort
                        },
                        onSelectModelAndEffort: { modelOption, draftedEffort in
                            let resolved = ComposerView.resolveModelSelection(
                                picked: modelOption,
                                currentEffort: draftedEffort ?? (selectedReasoning.isEmpty ? nil : selectedReasoning),
                                availableModels: availableModels,
                                allowExtreme: store.allowExtremeReasoning,
                                harnessDefault: store.catalog?.defaultReasoning(for: selectedHarness.harnessGroup),
                                preferHarnessDefault: selectedHarness.harnessGroup != .antigravity
                            )
                            store.newThreadConfig.modelId = resolved.modelId
                            store.newThreadConfig.reasoning = resolved.effort ?? ""
                        },
                        onTranscribeAudio: { wavData, onProgress in
                            try await store.transcribeDictation(wavData: wavData, onProgress: onProgress)
                        },
                        onStartDictationStream: { contentType, onBytesUploaded in
                            store.startStreamingDictationUpload(contentType: contentType, onBytesUploaded: onBytesUploaded)
                        },
                        onDictationStart: {
                            await store.prewarmDictation()
                        },
                        onSend: { _ in
                            Task { await startAndSend() }
                        },
                        onAbort: {}
                    )
                }
                .padding(.horizontal, SHSpacing.md)
                .padding(.bottom, SHSpacing.sm)
                .padding(.top, SHSpacing.xs)
            }
        }
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            // The route's harness applies once per visit; after that the user's pick on this page wins.
            if !didApplyInitialHarness {
                didApplyInitialHarness = true
                if let resolved = store.resolvedStartHarness(preferred: initialHarness.harnessGroup) {
                    selectHarness(resolved)
                }
            } else {
                ensureValidSelectedHarness()
            }
            syncSetupForCurrentHarness()
        }
        .onChange(of: initialHarness) { _, next in
            if let resolved = store.resolvedStartHarness(preferred: next.harnessGroup) {
                selectHarness(resolved)
            }
        }
        .onChange(of: store.harnesses) { _, _ in
            ensureValidSelectedHarness()
        }
        .onChange(of: store.settings.enabledHarnesses) { _, _ in
            ensureValidSelectedHarness()
        }
        .onChange(of: store.catalog) { _, _ in
            syncSetupForCurrentHarness()
        }
    }

    // MARK: - Harness Picker (on the page)

    /// The selected harness's logo on a raised tile, with a title that names it.
    private var hero: some View {
        VStack(spacing: 10) {
            if hasStartableHarness {
                HarnessLogoView(harness: selectedHarness.kind, size: 24)
                    .frame(width: 48, height: 48)
                    .shRaisedSurface(SHColor.surfacePopover, cornerRadius: SHRadius.lg, elevation: .card)
                    .id(selectedHarness)
                    .transition(.opacity.combined(with: .scale(scale: 0.9)))
                Text("Start a new \(Self.cardTitle(selectedHarness)) thread")
                    .font(SHTypography.title)
                    .foregroundStyle(SHColor.inkPrimary)
                    .multilineTextAlignment(.center)
                    .contentTransition(.opacity)
                Text("Choose a project and model below, then send your first message.")
                    .font(SHTypography.caption)
                    .foregroundStyle(SHColor.inkMuted)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                Image(systemName: store.harnessesNeedingLogin.isEmpty ? "tray" : "terminal")
                    .font(.system(size: 20, weight: .medium))
                    .foregroundStyle(SHColor.inkSecondary)
                    .frame(width: 48, height: 48)
                    .shRaisedSurface(SHColor.surfacePopover, cornerRadius: SHRadius.lg, elevation: .card)
                Text(store.harnessesNeedingLogin.isEmpty ? "No available harnesses" : "Sign in required")
                    .font(SHTypography.title)
                    .foregroundStyle(SHColor.inkPrimary)
                    .multilineTextAlignment(.center)
                Text(
                    store.harnessesNeedingLogin.isEmpty
                        ? "Install or enable a harness in Settings to start a new thread."
                        : "Sign in to an installed harness in your desktop terminal to start threads here."
                )
                    .font(SHTypography.caption)
                    .foregroundStyle(SHColor.inkMuted)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: 300)
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("draft.hero")
    }

    /// New Claude chats always start in tmux, so the card says just "Claude".
    static func cardTitle(_ kind: StartHarnessKind) -> String {
        kind.harnessGroup == .claude ? "Claude" : kind.label
    }

    static func cardCaption(_ kind: StartHarnessKind) -> String {
        switch kind {
        case .antigravity: return "Direct ACP conversation"
        case .codex: return "OpenAI Codex thread"
        case .claudeCli, .claudeTmux: return "tmux + remote control"
        case .muse: return "Headless exec, resumable"
        case .pi: return "Pi RPC session, steerable"
        case .opencode: return "OpenCode server session, steerable"
        case .grok: return "Grok ACP session, steerable"
        }
    }

    /// The available, enabled, signed-in harnesses as raised cards, two to a row. An odd one out takes a full row.
    private var harnessGrid: some View {
        let kinds = pickableHarnesses
        let rows = stride(from: 0, to: kinds.count, by: 2).map { Array(kinds[$0..<min($0 + 2, kinds.count)]) }
        return VStack(spacing: 10) {
            ForEach(rows, id: \.self) { row in
                HStack(spacing: 10) {
                    ForEach(row) { kind in
                        harnessCard(kind)
                    }
                }
            }
        }
    }

    private var needsLoginCard: some View {
        let hostName = store.pairedHostName.isEmpty ? "desktop" : store.pairedHostName
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "terminal")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Color.orange.opacity(0.9))
                Text("Sign in required on \(hostName)")
                    .font(SHTypography.caption.weight(.semibold))
                    .foregroundStyle(SHColor.inkPrimary)
            }
            ForEach(store.harnessesNeedingLogin) { detection in
                let cmd = detection.auth?.loginCommand ?? detection.id.rawValue
                let isOpening = openingLoginFor == detection.id
                HStack(spacing: 10) {
                    HarnessLogoView(group: detection.id, size: 17)
                        .frame(width: 20, height: 20)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(detection.id.title)
                            .font(SHTypography.label.weight(.semibold))
                            .foregroundStyle(SHColor.inkPrimary)
                        Text("Run `\(cmd)` in terminal to sign in")
                            .font(SHTypography.micro)
                            .foregroundStyle(SHColor.inkMuted)
                    }
                    Spacer(minLength: 6)
                    Button {
                        Task {
                            openingLoginFor = detection.id
                            await store.controlHarness(detection.id, action: .openLoginTerminal)
                            openingLoginFor = nil
                            loginLaunchMessage = "Opened terminal on \(hostName) for \(detection.id.title)."
                        }
                    } label: {
                        Text(isOpening ? "Opening…" : "Open Terminal")
                            .font(SHTypography.micro.weight(.semibold))
                            .foregroundStyle(SHColor.inkPrimary)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(SHColor.surfaceRaised)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isOpening)
                }
            }
            if let msg = loginLaunchMessage {
                Text(msg)
                    .font(SHTypography.micro)
                    .foregroundStyle(SHColor.inkSecondary)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .shRaisedSurface(SHColor.surfaceSubtle, cornerRadius: SHRadius.lg, elevation: .tile)
        .accessibilityIdentifier("draft.needsLogin")
    }

    private func harnessCard(_ kind: StartHarnessKind) -> some View {
        let isSelected = selectedHarness == kind
        return Button {
            #if canImport(UIKit)
            UISelectionFeedbackGenerator().selectionChanged()
            #endif
            withAnimation(.easeInOut(duration: 0.18)) {
                selectHarness(kind)
            }
        } label: {
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 8) {
                    HarnessLogoView(harness: kind.kind, size: 17)
                        .frame(width: 18, height: 18)
                    Text(Self.cardTitle(kind))
                        .font(SHTypography.label.weight(.semibold))
                        .foregroundStyle(isSelected ? SHColor.inkPrimary : SHColor.inkSecondary)
                        .lineLimit(1)
                }
                Text(Self.cardCaption(kind))
                    .font(SHTypography.micro)
                    .foregroundStyle(isSelected ? SHColor.inkMuted : SHColor.inkFaint)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 13)
            .frame(maxWidth: .infinity, alignment: .leading)
            .shRaisedSurface(
                isSelected ? SHColor.surfaceBubble : SHColor.surfaceSubtle,
                cornerRadius: SHRadius.lg,
                elevation: isSelected ? .card : .tile
            )
            .contentShape(RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(Self.cardTitle(kind)), \(Self.cardCaption(kind))")
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier("draft.harness.\(kind.rawValue)")
    }

    private var optionsCard: some View {
        VStack(spacing: 0) {
            Menu {
                if !availableProjects.isEmpty {
                    ForEach(availableProjects) { project in
                        Button {
                            store.newThreadConfig.projectPath = project.path
                        } label: {
                            if selectedProjectPath == project.path {
                                Label(project.name, systemImage: "checkmark")
                            } else {
                                Text(project.name)
                            }
                        }
                    }
                } else {
                    Button {
                        store.newThreadConfig.projectPath = store.settings.defaultNewSessionCwd
                    } label: {
                        Label(projectDisplayName, systemImage: "checkmark")
                    }
                }
            } label: {
                HStack(spacing: SHCardMetrics.iconGap) {
                    optionIcon("folder")
                    Text("Project")
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(SHColor.inkPrimary)
                    Spacer(minLength: 8)
                    Text(projectDisplayName)
                        .font(SHTypography.label)
                        .foregroundStyle(SHColor.inkSecondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(SHColor.inkFaint)
                }
                .modifier(SHCardRowPadding())
                .contentShape(Rectangle())
            }
            .accessibilityLabel("Select project")
            .accessibilityIdentifier("draft.project")
        }
        .shRaisedSurface(SHColor.surfaceSubtle, cornerRadius: SHRadius.lg, elevation: .card)
    }

    private func optionIcon(_ systemName: String) -> some View {
        Image(systemName: systemName)
            .font(.system(size: 16, weight: .medium))
            .foregroundStyle(SHColor.inkSecondary)
            .frame(width: SHCardMetrics.iconColumn, height: SHCardMetrics.iconColumn)
    }

    // MARK: - Actions & Sync

    private func ensureValidSelectedHarness() {
        let valid = pickableHarnesses
        guard !valid.isEmpty else { return }
        if !valid.contains(selectedHarness), let first = valid.first {
            selectHarness(first)
        }
    }

    private func selectHarness(_ kind: StartHarnessKind) {
        if store.newThreadConfig.harness != kind {
            store.newThreadConfig.harness = kind
        }
        syncSetupForCurrentHarness()
    }

    /// Keeps an explicitly chosen project across harness switches (including one pre-selected by
    /// long-tapping a project section), and syncs the model & reasoning defaults for the harness.
    private func syncSetupForCurrentHarness() {
        let currentPath = selectedProjectPath.trimmingCharacters(in: .whitespacesAndNewlines)
        if currentPath.isEmpty {
            let projects = DraftProjectFilter.projects(for: selectedHarness.harnessGroup, in: store.catalog)
            if let first = projects.first {
                store.newThreadConfig.projectPath = first.path
            } else {
                store.newThreadConfig.projectPath = store.settings.defaultNewSessionCwd
            }
        }

        let models = availableModels
        if !models.contains(where: { $0.matches(selectedModelId) }) {
            let fallback = models.first(where: { $0.isDefault == true }) ?? models.first
            let nextId = fallback?.id ?? ""
            if selectedModelId != nextId {
                store.newThreadConfig.modelId = nextId
            }
        }
        syncReasoningForCurrentModel()
    }

    private func syncReasoningForCurrentModel() {
        let levels = reasoningLevels
        guard !levels.isEmpty else {
            if !selectedReasoning.isEmpty {
                store.newThreadConfig.reasoning = ""
            }
            return
        }
        if let matched = levels.first(where: { $0.lowercased() == selectedReasoning.lowercased() }) {
            if selectedReasoning != matched {
                store.newThreadConfig.reasoning = matched
            }
            return
        }
        let harnessDefault = store.catalog?.defaultReasoning(for: selectedHarness.harnessGroup)
        let preferred: String = selectedHarness.harnessGroup == .antigravity
            ? (currentModel?.defaultReasoningLevel ?? harnessDefault ?? "high")
            : (harnessDefault ?? currentModel?.defaultReasoningLevel ?? "high")
        store.newThreadConfig.reasoning = ReasoningEffortPolicy.defaultLevel(
            from: levels, preferred: preferred, allowExtreme: store.allowExtremeReasoning
        ) ?? ""
    }

    /// Builds the session start request from the current New Chat configuration.
    /// Claude threads always launch with Remote Control enabled by default.
    public static func makeStartRequest(
        config: NewThreadDraftConfig,
        defaultCwd: String,
        prompt: String?
    ) -> StartSessionRequest {
        let cwd = config.projectPath.trimmingCharacters(in: .whitespacesAndNewlines)
        return StartSessionRequest(
            harness: config.harness,
            cwd: cwd.isEmpty ? defaultCwd : cwd,
            prompt: prompt,
            model: config.modelId.isEmpty ? nil : config.modelId,
            reasoningEffort: config.reasoning.isEmpty ? nil : config.reasoning,
            remoteControl: config.harness.harnessGroup == .claude ? true : nil
        )
    }

    private func startAndSend() async {
        let trimmedPrompt = promptText.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let pendingAttachments = attachments
        guard !trimmedPrompt.isEmpty || !pendingAttachments.isEmpty else { return }

        isStarting = true
        defer { isStarting = false }

        let req = Self.makeStartRequest(
            config: store.newThreadConfig,
            defaultCwd: store.settings.defaultNewSessionCwd,
            prompt: trimmedPrompt.isEmpty ? nil : trimmedPrompt
        )

        // The draft is cleared only once the host has accepted the new session.
        if let newId = await store.startSession(req) {
            store.clearNewThreadDraft()
            if !pendingAttachments.isEmpty {
                store.submitMessage(for: newId, text: "", attachments: pendingAttachments)
            }
            onSessionCreated(newId)
        }
    }
}
