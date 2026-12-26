import AVFoundation
import os
#if canImport(Photos)
import Photos
#endif
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
#if canImport(UIKit)
import UIKit
#endif

private struct VideoTransferable: Transferable {
    let url: URL
    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(contentType: .movie) { movie in
            SentTransferredFile(movie.url)
        } importing: { received in
            let dst = FileManager.default.temporaryDirectory
                .appendingPathComponent("sh-video-\(UUID().uuidString).\(received.file.pathExtension.isEmpty ? "mov" : received.file.pathExtension)")
            try? FileManager.default.removeItem(at: dst)
            try FileManager.default.copyItem(at: received.file, to: dst)
            return Self(url: dst)
        }
    }
}

public struct MasterEnginePickerConfig: Equatable {
    public let activeHarness: HarnessGroup
    public let activeModel: String
    public let availableHarnesses: [HarnessGroup]
    public let modelsByHarness: [HarnessGroup: [HarnessModelOption]]
    public let allowExtremeReasoning: Bool

    public init(
        activeHarness: HarnessGroup,
        activeModel: String,
        availableHarnesses: [HarnessGroup],
        modelsByHarness: [HarnessGroup: [HarnessModelOption]],
        allowExtremeReasoning: Bool = false
    ) {
        self.activeHarness = activeHarness
        self.activeModel = activeModel
        self.availableHarnesses = availableHarnesses
        self.modelsByHarness = modelsByHarness
        self.allowExtremeReasoning = allowExtremeReasoning
    }
}

public struct ComposerView: View {
    public let harness: HarnessKind
    public let model: String?
    public let reasoningEffort: String?
    public let placeholder: String
    public let allowsQueueMenu: Bool
    public let modelMenuIdentifier: String
    @Binding public var text: String
    public let attachments: [ImageAttachment]
    public let uploadingAttachmentIds: Set<String>
    public let availableModels: [HarnessModelOption]
    public let reasoningLevels: [String]
    /// The harness's own default effort from the host's catalog, used when neither the session
    /// nor its model names one.
    public let harnessDefaultEffort: String?
    /// Whether extreme thinking effort levels (e.g. `max`, `ultra`) are offered in the menu.
    public let allowExtremeReasoning: Bool
    public let isSending: Bool
    public let isStreaming: Bool
    public let isAgentBusy: Bool
    public let onPickPhotoData: (Data, String) -> Void
    public let onPickFileData: ((Data, String, String, Data?) -> Void)?
    /// Why the mic cannot be used (dictation not set up on the desktop), or nil when it can.
    public let dictationUnavailableReason: String?
    public let onRemoveAttachment: (String) -> Void
    public let onTapAttachment: (ImageAttachment) -> Void
    public let onSelectModel: ((HarnessModelOption) -> Void)?
    public let onSelectReasoningEffort: ((String) -> Void)?
    public let onSelectModelAndEffort: ((HarnessModelOption, String?) -> Void)?
    /// Master Orchestrator only: harness + model picker state and change callback.
    public let masterEngineConfig: MasterEnginePickerConfig?
    public let onSelectMasterEngine: ((HarnessGroup, String) -> Void)?
    public let onTranscribeAudio: DictationController.TranscribeHandler?
    public let onStartDictationStream: DictationController.StreamFactory?
    /// Runs when recording starts, so the host connection can be opened while the user speaks.
    public let onDictationStart: (@MainActor () async -> Void)?
    public let onSend: (SendMode) -> Void
    public let onAbort: () -> Void

    @State private var selectedMediaItems: [PhotosPickerItem] = []
    @State private var isDictationReasonPresented = false
    @State private var isPhotoPickerPresented: Bool = false
    @State private var isFileImporterPresented: Bool = false
    @State private var dictation = DictationController()
    /// Set when send is tapped while dictation is recording or transcribing: the message goes
    /// out with this mode as soon as the dictated text has landed in the composer.
    @State private var pendingSendMode: SendMode?
    /// Bumped when dictated text lands, so the text view scrolls to its end.
    @State private var scrollToEndToken: Int = 0
    @State private var focusInputToken: Int = 0
    /// Debounced Stop button state so tapping Send turns immediately into Stop and brief
    /// gaps in host working state never flash Stop <-> Send back and forth.
    @State private var debouncedStopVisible: Bool = false
    @State private var postSendHoldUntil: Date = .distantPast
    @State private var stopDebounceTask: Task<Void, Never>? = nil

    /// Unified initializer shared by both live chat threads and the New Thread draft view.
    public init(
        harness: HarnessKind,
        model: String?,
        reasoningEffort: String?,
        placeholder: String? = nil,
        allowsQueueMenu: Bool = true,
        modelMenuIdentifier: String = "composer.model",
        text: Binding<String>,
        attachments: [ImageAttachment],
        uploadingAttachmentIds: Set<String> = [],
        availableModels: [HarnessModelOption] = [],
        reasoningLevels: [String] = [],
        harnessDefaultEffort: String? = nil,
        allowExtremeReasoning: Bool = false,
        isSending: Bool,
        isStreaming: Bool = false,
        isAgentBusy: Bool = false,
        onPickPhotoData: @escaping (Data, String) -> Void,
        onPickFileData: ((Data, String, String, Data?) -> Void)? = nil,
        dictationUnavailableReason: String? = nil,
        onRemoveAttachment: @escaping (String) -> Void,
        onTapAttachment: @escaping (ImageAttachment) -> Void,
        onSelectModel: ((HarnessModelOption) -> Void)? = nil,
        onSelectReasoningEffort: ((String) -> Void)? = nil,
        onSelectModelAndEffort: ((HarnessModelOption, String?) -> Void)? = nil,
        masterEngineConfig: MasterEnginePickerConfig? = nil,
        onSelectMasterEngine: ((HarnessGroup, String) -> Void)? = nil,
        onTranscribeAudio: DictationController.TranscribeHandler? = nil,
        onStartDictationStream: DictationController.StreamFactory? = nil,
        onDictationStart: (@MainActor () async -> Void)? = nil,
        onSend: @escaping (SendMode) -> Void,
        onAbort: @escaping () -> Void = {}
    ) {
        self.harness = harness
        self.model = model
        self.reasoningEffort = reasoningEffort
        self.placeholder = placeholder
            ?? (harness == .master
                ? "Ask Master Orchestrator anything, or /status…"
                : "Message \(HarnessVisual.forKind(harness).label)…")
        self.allowsQueueMenu = allowsQueueMenu
        self.modelMenuIdentifier = modelMenuIdentifier
        self._text = text
        self.attachments = attachments
        self.uploadingAttachmentIds = uploadingAttachmentIds
        self.availableModels = availableModels
        self.reasoningLevels = reasoningLevels
        self.harnessDefaultEffort = harnessDefaultEffort
        self.allowExtremeReasoning = allowExtremeReasoning
        self.isSending = isSending
        self.isStreaming = isStreaming
        self.isAgentBusy = isAgentBusy
        self.onPickPhotoData = onPickPhotoData
        self.onPickFileData = onPickFileData
        self.dictationUnavailableReason = dictationUnavailableReason
        self.onRemoveAttachment = onRemoveAttachment
        self.onTapAttachment = onTapAttachment
        self.onSelectModel = onSelectModel
        self.onSelectReasoningEffort = onSelectReasoningEffort
        self.onSelectModelAndEffort = onSelectModelAndEffort
        self.masterEngineConfig = masterEngineConfig
        self.onSelectMasterEngine = onSelectMasterEngine
        self.onTranscribeAudio = onTranscribeAudio
        self.onStartDictationStream = onStartDictationStream
        self.onDictationStart = onDictationStart
        self.onSend = onSend
        self.onAbort = onAbort
    }

    public init(
        session: UnifiedSession,
        text: Binding<String>,
        attachments: [ImageAttachment],
        uploadingAttachmentIds: Set<String> = [],
        availableModels: [HarnessModelOption] = [],
        reasoningLevels: [String] = [],
        harnessDefaultEffort: String? = nil,
        allowExtremeReasoning: Bool = false,
        isSending: Bool,
        isStreaming: Bool,
        isAgentBusy: Bool,
        onPickPhotoData: @escaping (Data, String) -> Void,
        onPickFileData: ((Data, String, String, Data?) -> Void)? = nil,
        dictationUnavailableReason: String? = nil,
        onRemoveAttachment: @escaping (String) -> Void,
        onTapAttachment: @escaping (ImageAttachment) -> Void,
        onSelectModel: ((HarnessModelOption) -> Void)? = nil,
        onSelectReasoningEffort: ((String) -> Void)? = nil,
        onSelectModelAndEffort: ((HarnessModelOption, String?) -> Void)? = nil,
        masterEngineConfig: MasterEnginePickerConfig? = nil,
        onSelectMasterEngine: ((HarnessGroup, String) -> Void)? = nil,
        onTranscribeAudio: DictationController.TranscribeHandler? = nil,
        onStartDictationStream: DictationController.StreamFactory? = nil,
        onDictationStart: (@MainActor () async -> Void)? = nil,
        onSend: @escaping (SendMode) -> Void,
        onAbort: @escaping () -> Void
    ) {
        self.init(
            harness: session.harness,
            model: session.model,
            reasoningEffort: session.reasoningEffort,
            placeholder: session.isMaster
                ? "Ask Master Orchestrator anything, or /status…"
                : "Message \(HarnessVisual.forKind(session.harness).label)…",
            allowsQueueMenu: true,
            modelMenuIdentifier: "composer.model",
            text: text,
            attachments: attachments,
            uploadingAttachmentIds: uploadingAttachmentIds,
            availableModels: availableModels,
            reasoningLevels: reasoningLevels,
            harnessDefaultEffort: harnessDefaultEffort,
            allowExtremeReasoning: allowExtremeReasoning,
            isSending: isSending,
            isStreaming: isStreaming,
            isAgentBusy: isAgentBusy,
            onPickPhotoData: onPickPhotoData,
            onPickFileData: onPickFileData,
            dictationUnavailableReason: dictationUnavailableReason,
            onRemoveAttachment: onRemoveAttachment,
            onTapAttachment: onTapAttachment,
            onSelectModel: onSelectModel,
            onSelectReasoningEffort: onSelectReasoningEffort,
            onSelectModelAndEffort: onSelectModelAndEffort,
            masterEngineConfig: masterEngineConfig,
            onSelectMasterEngine: onSelectMasterEngine,
            onTranscribeAudio: onTranscribeAudio,
            onStartDictationStream: onStartDictationStream,
            onDictationStart: onDictationStart,
            onSend: onSend,
            onAbort: onAbort
        )
    }

    private var hasContent: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty
    }

    private var rawWantsStop: Bool {
        (isStreaming || isAgentBusy) && !hasContent && dictation.state == .idle
    }

    private var showsStopButton: Bool {
        // Any typed text, attachment, or active dictation needs Send immediately.
        guard !hasContent && dictation.state == .idle else { return false }
        return debouncedStopVisible || rawWantsStop
    }

    private var stopSyncKey: String {
        "\(rawWantsStop)|\(hasContent)|\(dictation.state == .idle)"
    }

    private static let effortSuffixes = ["-low", "-medium", "-high", "-xhigh", "-max"]

    nonisolated static func baseModelStem(_ id: String) -> String {
        let lower = id.lowercased()
        for suf in effortSuffixes where lower.hasSuffix(suf) {
            return String(id.dropLast(suf.count))
        }
        return id
    }

    private static func embeddedEffort(from id: String?) -> String? {
        guard let lower = id?.lowercased() else { return nil }
        for suf in effortSuffixes where lower.hasSuffix(suf) {
            return String(suf.dropFirst())
        }
        return nil
    }

    nonisolated static func cleanBaseDisplayLabel(_ label: String) -> String {
        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        let effortTags = [
            " (none)",
            " (minimal)",
            " (low)",
            " (medium)",
            " (high)",
            " (xhigh)",
            " (extra high)",
            " (max)",
            " (ultra)",
        ]
        let lowered = trimmed.lowercased()
        for tag in effortTags where lowered.hasSuffix(tag) {
            return String(trimmed.dropLast(tag.count))
        }
        return trimmed
    }

    /// Resolves the model ID and next thinking effort when picking a model from the menu.
    /// Shared by live chat sessions and the new-thread draft view.
    nonisolated static func resolveModelSelection(
        picked: HarnessModelOption,
        currentEffort: String?,
        availableModels: [HarnessModelOption],
        allowExtreme: Bool,
        harnessDefault: String? = nil,
        preferHarnessDefault: Bool = false
    ) -> (modelId: String, effort: String?) {
        let levels = ReasoningEffortPolicy.offered(picked.reasoningLevels ?? [], allowExtreme: allowExtreme)
        guard !levels.isEmpty else {
            return (picked.id, nil)
        }
        let nextEffort: String?
        if let existing = currentEffort,
           let matched = levels.first(where: { $0.lowercased() == existing.lowercased() }) {
            nextEffort = matched
        } else {
            let preferredDefault = preferHarnessDefault
                ? (harnessDefault ?? picked.defaultReasoningLevel)
                : (picked.defaultReasoningLevel ?? harnessDefault)
            nextEffort = ReasoningEffortPolicy.defaultLevel(
                from: levels,
                preferred: preferredDefault,
                allowExtreme: allowExtreme
            )
        }
        // If this harness encodes effort in sibling model slugs (e.g. Antigravity gemini-4-neon-high),
        // map to the matching sibling slug for `nextEffort` when present.
        if let nextEffort {
            let resolved = resolveEffortSelection(
                effort: nextEffort,
                currentModel: picked.id,
                availableModels: availableModels
            )
            return (resolved.modelId ?? picked.id, resolved.effort)
        }
        return (picked.id, nextEffort)
    }

    /// Resolves the target model slug and effort when scrubbing or tapping a thinking effort level.
    /// For Antigravity, effort variants are sibling model slugs (e.g. `gemini-4-neon-high` -> `gemini-4-neon-medium`).
    nonisolated static func resolveEffortSelection(
        effort: String,
        currentModel: String?,
        availableModels: [HarnessModelOption]
    ) -> (modelId: String?, effort: String) {
        var targetModel = currentModel
        if let raw = currentModel {
            let lower = raw.lowercased()
            for suf in effortSuffixes where lower.hasSuffix(suf) {
                let candidate = String(raw.dropLast(suf.count)) + "-" + effort.lowercased()
                if let match = availableModels.first(where: { $0.id.lowercased() == candidate.lowercased() }) {
                    targetModel = match.id
                }
                break
            }
        }
        return (targetModel, effort)
    }

    /// Deduplicates sibling effort-suffixed slugs (e.g. Antigravity `gemini-4-neon-high` / `-medium`)
    /// so the Model menu stays clean while the Thinking Effort slider switches the effort variant.
    private var menuModelOptions: [(stem: String, displayLabel: String, representative: HarnessModelOption)] {
        var seen: [String] = []
        var byStem: [String: HarnessModelOption] = [:]
        let activeStem = model.map(Self.baseModelStem)
        for opt in availableModels {
            let stem = Self.baseModelStem(opt.id)
            if byStem[stem] == nil {
                seen.append(stem)
                byStem[stem] = opt
            } else if stem == activeStem && opt.id == model {
                byStem[stem] = opt
            }
        }
        return seen.compactMap { stem in
            guard let rep = byStem[stem] else { return nil }
            return (stem, Self.cleanBaseDisplayLabel(rep.label), rep)
        }
    }

    /// The menu row that stands for the model in use. It follows the same rules as the label
    /// on the pill, so the row with the checkmark is always the model the pill names: the
    /// session's model by its stem, else by a catalog id, label or alias, and for a session
    /// that reports no model, the harness's default.
    nonisolated static func selectedModelStem(model: String?, availableModels: [HarnessModelOption]) -> String? {
        let stems = Set(availableModels.map { baseModelStem($0.id) })
        if let raw = model, !raw.isEmpty {
            let stem = baseModelStem(raw)
            if stems.contains(stem) { return stem }
            return availableModels.first(where: { $0.matches(raw) || $0.matches(stem) }).map { baseModelStem($0.id) }
        }
        let fallback = availableModels.first(where: { $0.isDefault == true }) ?? availableModels.first
        return fallback.map { baseModelStem($0.id) }
    }

    private var currentModelLabel: String {
        if let raw = model, !raw.isEmpty {
            if let match = availableModels.first(where: { $0.matches(raw) }) {
                return Self.cleanBaseDisplayLabel(match.label)
            }
            return Self.cleanBaseDisplayLabel(Self.baseModelStem(raw))
        }
        if let def = availableModels.first(where: { $0.isDefault == true }) ?? availableModels.first {
            return Self.cleanBaseDisplayLabel(def.label)
        }
        return HarnessVisual.forKind(harness).label
    }

    /// The effort the session is using. A session that reports none falls back to the harness's
    /// configured default (for Codex/Claude/Muse/Pi, e.g. `~/.codex/config.toml`) or the model's
    /// default (for Antigravity, where each model slug bakes in its own default). When none of
    /// these is known there is no effort to show; the highest offered level is never assumed.
    nonisolated static func resolvedEffort(
        embedded: String?,
        sessionEffort: String?,
        modelDefault: String?,
        harnessDefault: String?,
        preferHarnessDefault: Bool = false
    ) -> String? {
        let defaults = preferHarnessDefault
            ? [harnessDefault, modelDefault]
            : [modelDefault, harnessDefault]
        for candidate in [embedded, sessionEffort] + defaults {
            if let candidate, !candidate.isEmpty { return candidate }
        }
        return nil
    }

    /// The catalog entry for the active model, or the harness's default model when none is set.
    private var currentModelOption: HarnessModelOption? {
        if let raw = model, !raw.isEmpty {
            return availableModels.first(where: { $0.matches(raw) })
        }
        return availableModels.first(where: { $0.isDefault == true })
    }

    private var activeEffort: String? {
        Self.resolvedEffort(
            embedded: Self.embeddedEffort(from: model),
            sessionEffort: reasoningEffort,
            modelDefault: currentModelOption?.defaultReasoningLevel,
            harnessDefault: harnessDefaultEffort,
            preferHarnessDefault: harness.harnessGroup != .antigravity
        )
    }

    private var currentEffortLabel: String? {
        if let embedded = Self.embeddedEffort(from: model) {
            return SHThinkingEffortSlider.displayName(for: embedded)
        }
        guard !reasoningLevels.isEmpty else { return nil }
        return activeEffort.map(SHThinkingEffortSlider.displayName(for:))
    }

    /// Height of every control in the composer's bottom row (and the width of the round ones).
    static let controlSize: CGFloat = SHLayout.controlSize

    public var body: some View {
        SHComposerSurface {
            VStack(spacing: 0) {
                if !attachments.isEmpty {
                    SHAttachmentThumbStrip(
                        items: attachments.map { att in
                            SHAttachmentThumbItem(
                                id: att.id,
                                name: att.name,
                                path: att.path,
                                mimeType: att.mimeType,
                                dataUrl: att.previewDataUrl,
                                sizeBytes: att.sizeBytes,
                                isUploading: uploadingAttachmentIds.contains(att.id)
                            )
                        },
                        thumbSize: SHLayout.composerThumbSize,
                        onTap: { item in
                            if let match = attachments.first(where: { $0.id == item.id }) {
                                onTapAttachment(match)
                            }
                        },
                        onRemove: onRemoveAttachment
                    )
                    .padding(.horizontal, 12)
                    .padding(.top, 3)
                    .padding(.bottom, 2)
                }

                if let err = dictation.errorMessage {
                    Button {
                        dictation.errorMessage = nil
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "mic.slash.fill")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(SHColor.statusDanger)
                            Text(err)
                                .font(SHTypography.caption.weight(.medium))
                                .foregroundStyle(SHColor.statusDanger)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                            Spacer(minLength: 8)
                            Image(systemName: "xmark")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(SHColor.inkSecondary)
                                .frame(width: 28, height: 28)
                                .background(SHColor.surfaceRaised.opacity(0.75), in: Circle())
                        }
                        .padding(.leading, 12)
                        .padding(.trailing, 6)
                        .padding(.vertical, 6)
                        .frame(minHeight: 40)
                        .background(
                            RoundedRectangle(
                                cornerRadius: SHRadius.concentric(SHRadius.panel, inset: 10),
                                style: .continuous
                            )
                            .fill(SHColor.statusDanger.opacity(0.11))
                        )
                        .overlay(
                            RoundedRectangle(
                                cornerRadius: SHRadius.concentric(SHRadius.panel, inset: 10),
                                style: .continuous
                            )
                            .strokeBorder(SHColor.statusDanger.opacity(0.24), lineWidth: 1)
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Dismiss dictation error: \(err)")
                    .accessibilityIdentifier("composer.dictationError")
                    .padding(.horizontal, 10)
                    .padding(.top, 10)
                    .padding(.bottom, 4)
                }

                SHPasteableTextInput(
                    text: $text,
                    placeholder: placeholder,
                    isLocked: dictation.state == .transcribing,
                    scrollToEndToken: scrollToEndToken,
                    focusToken: focusInputToken,
                    onPasteMedia: { handleClipboardPaste() }
                )
                .padding(.horizontal, 16)
                .padding(.top, dictation.errorMessage == nil ? 19 : 12)
                .padding(.bottom, 17)
                .contentShape(Rectangle())
                .onTapGesture {
                    focusInputToken += 1
                }

                HStack(spacing: 8) {
                    attachMenuButton
                    // The pill takes the width its text needs before the flexible gap gets any;
                    // without the priority the gap and the pill split the row and the text truncates.
                    combinedModelEffortPill
                        .layoutPriority(1)
                    Color.clear
                        .frame(minWidth: 4, maxWidth: .infinity, minHeight: Self.controlSize, maxHeight: Self.controlSize)
                        .contentShape(Rectangle())
                        .onTapGesture {
                            focusInputToken += 1
                        }
                    if onTranscribeAudio != nil {
                        micButton
                            .animation(.spring(response: 0.25, dampingFraction: 0.86), value: dictation.state)
                    }
                    actionButton
                }
                .padding(.horizontal, 11)
                .padding(.bottom, 11)
            }
        }
        .simultaneousGesture(
            DragGesture(minimumDistance: 14, coordinateSpace: .local)
                .onEnded { value in
                    let dy = value.translation.height
                    let dx = abs(value.translation.width)
                    if dy > 22 && dy > dx * 1.25 {
                        dismissKeyboard()
                    }
                }
        )
        .photosPicker(
            isPresented: $isPhotoPickerPresented,
            selection: $selectedMediaItems,
            maxSelectionCount: Self.remainingPhotoSelectionLimit(existingCount: attachments.count),
            matching: .any(of: [.images, .videos])
        )
        .onChange(of: selectedMediaItems) { _, newItems in
            guard !newItems.isEmpty else { return }
            let items = newItems
            selectedMediaItems = []
            handlePickedMediaItems(items)
        }
        .fileImporter(
            isPresented: $isFileImporterPresented,
            allowedContentTypes: [.item],
            allowsMultipleSelection: true
        ) { result in
            handleImportedFiles(result)
        }
        .onChange(of: text) { oldValue, newValue in
            if newValue != oldValue, !newValue.isEmpty, dictation.errorMessage != nil {
                dictation.errorMessage = nil
            }
        }
        .onAppear {
            stopDebounceTask?.cancel()
            stopDebounceTask = nil
            postSendHoldUntil = .distantPast
            debouncedStopVisible = rawWantsStop
            SHRecentPhotosLoader.shared.refreshInBackgroundIfAuthorized()
        }
        .onChange(of: stopSyncKey) { _, _ in
            reconcileStopButtonDebounce()
        }
        .onDisappear {
            pendingSendMode = nil
            stopDebounceTask?.cancel()
            stopDebounceTask = nil
            postSendHoldUntil = .distantPast
            if dictation.state != .idle {
                dictation.cancel()
            }
        }
    }

    private var attachMenuButton: some View {
        SHAttachMenu(
            onTapRecentMedia: { assetId in
                attachRecentMedia(id: assetId)
            },
            onChoosePhotosAndVideos: {
                isPhotoPickerPresented = true
            },
            onChooseFiles: {
                isFileImporterPresented = true
            }
        )
    }

    private func attachRecentMedia(id assetId: String) {
        #if canImport(UIKit)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        #endif
        Task { @MainActor in
            guard let payload = await SHRecentPhotosLoader.shared.loadMediaPayload(for: assetId) else { return }
            switch payload {
            case .photo(let data, let filename):
                onPickPhotoData(data, filename)
            case .video(let data, let mimeType, let filename, let previewJPEG):
                onPickFileData?(data, mimeType, filename, previewJPEG)
            }
        }
    }

    @ViewBuilder
    private var combinedModelEffortPill: some View {
        if harness == .master, let masterEngineConfig, let onSelectMasterEngine {
            SHMasterEngineMenu(
                config: masterEngineConfig,
                identifier: modelMenuIdentifier,
                onSelect: onSelectMasterEngine
            )
            .equatable()
        } else if !availableModels.isEmpty, let onSelectModel {
            let currentStem = Self.selectedModelStem(model: model, availableModels: availableModels)
            let options = menuModelOptions
            let supportsReasoning = harness != .master && onSelectReasoningEffort != nil
            let preferHarnessDefault = harness.harnessGroup != .antigravity
            SHModelEffortMenu(
                models: options.map { item in
                    let isCurrent = currentStem == item.stem
                    let offeredLevels: [String]
                    if !supportsReasoning {
                        offeredLevels = []
                    } else if isCurrent {
                        offeredLevels = reasoningLevels
                    } else {
                        offeredLevels = ReasoningEffortPolicy.offered(
                            item.representative.reasoningLevels ?? [],
                            allowExtreme: allowExtremeReasoning
                        )
                    }
                    let preferredDefault = preferHarnessDefault
                        ? (harnessDefaultEffort ?? item.representative.defaultReasoningLevel)
                        : (item.representative.defaultReasoningLevel ?? harnessDefaultEffort)
                    let defaultEffort = ReasoningEffortPolicy.defaultLevel(
                        from: offeredLevels,
                        preferred: preferredDefault,
                        allowExtreme: allowExtremeReasoning
                    )
                    return SHModelEffortMenu.ModelItem(
                        id: item.stem,
                        label: item.displayLabel,
                        isSelected: isCurrent,
                        efforts: offeredLevels,
                        defaultEffort: defaultEffort
                    )
                },
                efforts: !supportsReasoning ? [] : reasoningLevels.map { level in
                    SHModelEffortMenu.EffortItem(level: level, isSelected: activeEffort?.lowercased() == level.lowercased())
                },
                harness: harness,
                title: currentModelLabel,
                effortLabel: currentEffortLabel,
                accessibilityText: "Switch model and effort",
                identifier: modelMenuIdentifier,
                onSelectModel: { stem in
                    if let match = options.first(where: { $0.stem == stem }) {
                        onSelectModel(match.representative)
                    }
                },
                onSelectEffort: { level in onSelectReasoningEffort?(level) },
                onCommitModelAndEffort: { stem, effort in
                    guard let match = options.first(where: { $0.stem == stem }) else { return }
                    if let onSelectModelAndEffort {
                        onSelectModelAndEffort(match.representative, effort)
                    } else {
                        onSelectModel(match.representative)
                    }
                }
            )
            .equatable()
        } else {
            HStack(spacing: 5) {
                HarnessLogoView(harness: harness, size: 12.5)
                Text(currentModelLabel)
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(SHColor.inkMuted)
                    .lineLimit(1)
            }
            .padding(.horizontal, 12)
            .frame(height: ComposerView.controlSize)
            .shRaisedControl(SHColor.surfaceBubble.opacity(0.6), in: Capsule())
        }
    }

    @ViewBuilder
    private var micButton: some View {
        switch dictation.state {
        case .idle:
            if let reason = dictationUnavailableReason {
                // Dictation is not set up on the desktop: the mic is shown dimmed and a tap
                // explains why instead of starting a recording.
                Button {
                    isDictationReasonPresented = true
                } label: {
                    Image(systemName: "mic.slash.fill")
                        .font(.system(size: 15.5, weight: .medium))
                        .foregroundStyle(SHColor.inkFaint)
                        .frame(width: Self.controlSize, height: Self.controlSize)
                        .shRaisedControl(SHColor.surfaceBubble.opacity(0.5), in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Voice dictation unavailable")
                .accessibilityHint(reason)
                .accessibilityIdentifier("composer.mic.unavailable")
                .alert("Dictation Isn’t Set Up", isPresented: $isDictationReasonPresented) {
                    Button("OK", role: .cancel) {}
                } message: {
                    Text("\(reason).")
                }
            } else {
                Button {
                    triggerHaptic(.light)
                    Task { await handleDictationTap() }
                } label: {
                    Image(systemName: "mic.fill")
                        .font(.system(size: 15.5, weight: .medium))
                        .foregroundStyle(SHColor.inkMuted)
                        .frame(width: Self.controlSize, height: Self.controlSize)
                        .shRaisedControl(SHColor.surfaceBubble, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Start voice dictation")
                .accessibilityIdentifier("composer.mic")
            }

        case .recording:
            let liveLevel = dictation.levelHistory.last ?? dictation.normalizedLevel
            Button {
                triggerHaptic(.medium)
                Task { await handleDictationTap() }
            } label: {
                SHDictationCircularGauge(
                    fill: SHCircularGaugeMetrics.audioFillFraction(for: liveLevel),
                    tint: SHColor.statusDanger,
                    trackTint: SHColor.statusDanger.opacity(0.20),
                    centerSystemImage: "stop.fill",
                    centerSymbolSize: 9.5,
                    centerTint: SHColor.statusDanger,
                    surfaceFill: SHColor.surfaceBubble,
                    surfaceWash: SHColor.statusDanger.opacity(0.08),
                    fillAnimation: .easeOut(duration: 0.06)
                )
            }
            .id("mic.recording")
            .buttonStyle(.plain)
            .accessibilityLabel("Stop recording and transcribe")
            .accessibilityValue("\(Int((max(0, min(1, Double(liveLevel))) * 100).rounded())) percent input level")
            .accessibilityIdentifier("composer.mic")

        case .transcribing:
            let isAwaitingTranscript = dictation.uploadProgress >= 0.999
            Button {
                triggerHaptic(.light)
                pendingSendMode = nil
                dictation.cancel()
            } label: {
                SHDictationUploadCircularGauge(progress: dictation.uploadProgress)
            }
            .id("mic.transcribing")
            .buttonStyle(.plain)
            .accessibilityLabel(isAwaitingTranscript ? "Transcribing voice audio, tap to cancel" : "Uploading voice audio, tap to cancel")
            .accessibilityValue("\(Int((dictation.uploadProgress * 100).rounded())) percent")
            .accessibilityIdentifier("composer.mic")
        }
    }

    private func handleDictationTap() async {
        guard let transcribe = onTranscribeAudio else { return }
        let wasRecording = dictation.state == .recording
        let spoken = await dictation.toggleRecording(
            prewarm: onDictationStart,
            streamFactory: onStartDictationStream,
            transcribe: transcribe
        )
        if let spoken, !spoken.isEmpty {
            text = ComposerDictation.appending(spoken, to: text)
            scrollToEndToken += 1
        }
        guard wasRecording, !dictation.wasCancelled, let mode = pendingSendMode else {
            if dictation.wasCancelled { pendingSendMode = nil }
            return
        }
        pendingSendMode = nil
        // A failed transcription leaves the composer text as it is and sends nothing.
        if ComposerDictation.shouldSendAfterFinalizing(text: text, hasAttachments: !attachments.isEmpty, errorMessage: dictation.errorMessage) {
            if mode == .steer && allowsQueueMenu {
                enterPostSendStopHold()
            }
            onSend(mode)
        }
    }

    /// Send, finishing any in-progress dictation first so the dictated text is part of the message.
    private func handleSendTap(_ mode: SendMode) {
        switch dictation.state {
        case .idle:
            if mode == .steer && allowsQueueMenu {
                enterPostSendStopHold()
            }
            onSend(mode)
        case .recording:
            guard pendingSendMode == nil else { return }
            pendingSendMode = mode
            Task { await handleDictationTap() }
        case .transcribing:
            // The stop tap's task is already waiting on the transcription and will send.
            pendingSendMode = mode
        }
    }

    private func enterPostSendStopHold() {
        stopDebounceTask?.cancel()
        stopDebounceTask = nil
        postSendHoldUntil = Date().addingTimeInterval(ComposerStopButtonPolicy.postSendHoldSeconds)
        debouncedStopVisible = true
        scheduleReturnToSend(after: ComposerStopButtonPolicy.postSendHoldSeconds)
    }

    private func reconcileStopButtonDebounce() {
        let action = ComposerStopButtonPolicy.nextAction(
            currentlyShowingStop: debouncedStopVisible,
            rawWantsStop: rawWantsStop,
            hasContentOrDictating: hasContent || dictation.state != .idle,
            now: Date(),
            postSendHoldUntil: postSendHoldUntil
        )
        switch action {
        case .holdStop:
            stopDebounceTask?.cancel()
            stopDebounceTask = nil
            debouncedStopVisible = true
        case .showSendImmediately:
            stopDebounceTask?.cancel()
            stopDebounceTask = nil
            postSendHoldUntil = .distantPast
            debouncedStopVisible = false
        case .debounceBackToSend(let delay):
            scheduleReturnToSend(after: delay)
        case .staySend:
            stopDebounceTask?.cancel()
            stopDebounceTask = nil
            debouncedStopVisible = false
        }
    }

    private func scheduleReturnToSend(after delay: TimeInterval) {
        stopDebounceTask?.cancel()
        let nanos = UInt64(max(0.05, delay) * 1_000_000_000)
        stopDebounceTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: nanos)
            guard !Task.isCancelled else { return }
            stopDebounceTask = nil
            if rawWantsStop {
                debouncedStopVisible = true
            } else {
                postSendHoldUntil = .distantPast
                debouncedStopVisible = false
            }
        }
    }

    private var isFinalizingDictationForSend: Bool { pendingSendMode != nil }

    /// Default tap immediately steers (`SendMode.steer`). Long-press opens a menu to Steer Now or Queue for Later.
    @ViewBuilder
    private var actionButton: some View {
        if showsStopButton {
            Button {
                triggerHaptic(.medium)
                stopDebounceTask?.cancel()
                stopDebounceTask = nil
                postSendHoldUntil = .distantPast
                debouncedStopVisible = false
                onAbort()
            } label: {
                SHRoundControlLabel(systemImage: "stop.fill", symbolSize: 13, weight: .bold, isProminent: true)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Stop agent")
            .accessibilityIdentifier("composer.stop")
        } else {
            let canSend = (hasContent || dictation.state != .idle) && !isSending && !isFinalizingDictationForSend
            ZStack {
                Group {
                    if isSending || isFinalizingDictationForSend {
                        SHActivityPulse(tint: SHColor.surfaceRail, size: 11)
                    } else {
                        Image(systemName: "arrow.up")
                            .font(.system(size: 16, weight: .bold))
                            .foregroundStyle(SHColor.surfaceRail)
                    }
                }
                .frame(width: Self.controlSize, height: Self.controlSize)
                .shRaisedControl(SHColor.inkPrimary, in: Circle())
                .opacity(canSend ? 1.0 : 0.28)

                #if canImport(UIKit)
                if allowsQueueMenu {
                    SHSendMenuButton(
                        isEnabled: canSend,
                        onSteer: {
                            triggerHaptic(.light)
                            handleSendTap(.steer)
                        },
                        onQueue: {
                            triggerHaptic(.light)
                            handleSendTap(.queue)
                        }
                    )
                    .frame(width: Self.controlSize, height: Self.controlSize)
                } else {
                    Button {
                        triggerHaptic(.light)
                        handleSendTap(.steer)
                    } label: {
                        // Color.clear alone takes no taps: the shape makes the whole circle the hit area.
                        Color.clear
                            .frame(width: Self.controlSize, height: Self.controlSize)
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSend)
                }
                #else
                Button {
                    triggerHaptic(.light)
                    handleSendTap(.steer)
                } label: {
                    Color.clear
                        .frame(width: Self.controlSize, height: Self.controlSize)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                #endif
            }
            .accessibilityElement(children: .ignore)
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel("Send message")
            .accessibilityIdentifier("composer.send")
        }
    }


    // MARK: - Clipboard Paste (Images, Videos, Files, and Text)

    private func handleClipboardPaste(allowTextFallback: Bool = false) {
        #if canImport(UIKit)
        let pb = UIPasteboard.general
        let providers = pb.itemProviders

        // 1. Direct UIImage(s) on pasteboard (screenshots, copied photos, browser images)
        if let images = pb.images, !images.isEmpty {
            let picked = Array(images.prefix(AppStore.maxAttachmentsPerMessage))
            Task {
                for (idx, img) in picked.enumerated() {
                    let jpeg = await Task.detached(priority: .userInitiated) { () -> Data? in
                        guard let raw = img.jpegData(compressionQuality: 0.9) ?? img.pngData() else { return nil }
                        return Self.downscaledJPEG(from: raw, maxDimension: 1600, quality: 0.75) ?? raw
                    }.value
                    if let jpeg {
                        onPickPhotoData(jpeg, "pasted-image-\(idx + 1).jpg")
                    }
                }
            }
            return
        }

        // 2. Videos, PDFs, or generic files via NSItemProvider
        let mediaProviders = providers.filter { prov in
            prov.hasItemConformingToTypeIdentifier(UTType.movie.identifier)
                || prov.hasItemConformingToTypeIdentifier(UTType.video.identifier)
                || prov.hasItemConformingToTypeIdentifier(UTType.image.identifier)
                || prov.hasItemConformingToTypeIdentifier(UTType.pdf.identifier)
                || prov.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier)
                || ClipboardAttachables.fileTypeIdentifier(in: prov.registeredTypeIdentifiers) != nil
        }
        if !mediaProviders.isEmpty {
            for (idx, prov) in mediaProviders.prefix(AppStore.maxAttachmentsPerMessage).enumerated() {
                if prov.hasItemConformingToTypeIdentifier(UTType.movie.identifier)
                    || prov.hasItemConformingToTypeIdentifier(UTType.video.identifier) {
                    let typeId = prov.hasItemConformingToTypeIdentifier(UTType.mpeg4Movie.identifier)
                        ? UTType.mpeg4Movie.identifier
                        : UTType.movie.identifier
                    prov.loadFileRepresentation(forTypeIdentifier: typeId) { url, _ in
                        guard let url else { return }
                        let ext = url.pathExtension.isEmpty ? "mov" : url.pathExtension.lowercased()
                        let tmp = FileManager.default.temporaryDirectory
                            .appendingPathComponent("sh-paste-video-\(UUID().uuidString).\(ext)")
                        guard (try? FileManager.default.copyItem(at: url, to: tmp)) != nil else { return }
                        Task {
                            let prepared = await Task.detached(priority: .userInitiated) { () -> (Data, String, String, Data?)? in
                                defer { try? FileManager.default.removeItem(at: tmp) }
                                guard let raw = try? Data(contentsOf: tmp), !raw.isEmpty else { return nil }
                                let mime = ext == "mp4" ? "video/mp4" : "video/quicktime"
                                let thumb = await Self.videoThumbnailJPEG(url: tmp)
                                return (raw, mime, "pasted-video-\(idx + 1).\(ext)", thumb)
                            }.value
                            if let (data, mime, name, thumb) = prepared {
                                await MainActor.run {
                                    onPickFileData?(data, mime, name, thumb)
                                }
                            }
                        }
                    }
                } else if prov.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                    prov.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { data, _ in
                        guard let data, !data.isEmpty else { return }
                        Task {
                            let jpeg = await Task.detached(priority: .userInitiated) {
                                Self.downscaledJPEG(from: data, maxDimension: 1600, quality: 0.75) ?? data
                            }.value
                            await MainActor.run {
                                onPickPhotoData(jpeg, "pasted-image-\(idx + 1).jpg")
                            }
                        }
                    }
                } else if prov.hasItemConformingToTypeIdentifier(UTType.pdf.identifier) {
                    let pdfName = (prov.suggestedName?.isEmpty == false ? prov.suggestedName! : "pasted-document-\(idx + 1)") + ".pdf"
                    prov.loadDataRepresentation(forTypeIdentifier: UTType.pdf.identifier) { data, _ in
                        guard let data, !data.isEmpty else { return }
                        Task { @MainActor in
                            onPickFileData?(data, "application/pdf", pdfName, nil)
                        }
                    }
                } else if !prov.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier),
                          let typeId = ClipboardAttachables.fileTypeIdentifier(in: prov.registeredTypeIdentifiers) {
                    // Any other file placed on the clipboard as data (a zip shared from
                    // another app, for example).
                    let suggested = prov.suggestedName
                    prov.loadFileRepresentation(forTypeIdentifier: typeId) { url, _ in
                        guard let url else { return }
                        let name = ClipboardAttachables.fileName(suggested: suggested, typeIdentifier: typeId, fallbackURL: url, index: idx)
                        let tmp = FileManager.default.temporaryDirectory
                            .appendingPathComponent("sh-paste-\(UUID().uuidString)", isDirectory: true)
                        try? FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
                        let dest = tmp.appendingPathComponent(name)
                        guard (try? FileManager.default.copyItem(at: url, to: dest)) != nil else { return }
                        Task { @MainActor in
                            handleImportedFiles(.success([dest]))
                        }
                    }
                } else if prov.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                    prov.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
                        let fileURL: URL?
                        if let u = item as? URL {
                            fileURL = u
                        } else if let d = item as? Data {
                            fileURL = URL(dataRepresentation: d, relativeTo: nil)
                        } else {
                            fileURL = nil
                        }
                        guard let fileURL else { return }
                        Task { @MainActor in
                            handleImportedFiles(.success([fileURL]))
                        }
                    }
                }
            }
            return
        }

        // 3. Plain text fallback (used when triggered from the '+' menu)
        if allowTextFallback, let str = pb.string, !str.isEmpty {
            if text.isEmpty {
                text = str
            } else {
                text += (text.hasSuffix(" ") || text.hasSuffix("\n") ? "" : " ") + str
            }
        }
        #endif
    }

    // MARK: - Media & File Picking Helpers

    nonisolated public static func remainingPhotoSelectionLimit(
        existingCount: Int,
        maxAttachments: Int = AppStore.maxAttachmentsPerMessage
    ) -> Int {
        max(1, maxAttachments - max(0, existingCount))
    }

    private func handlePickedMediaItems(_ items: [PhotosPickerItem]) {
        Task {
            for (index, item) in items.enumerated() {
                let isVideo = item.supportedContentTypes.contains(where: { $0.conforms(to: .movie) || $0.conforms(to: .video) })
                if isVideo, let video = try? await item.loadTransferable(type: VideoTransferable.self) {
                    let result = await Task.detached(priority: .userInitiated) { () -> (Data, String, String, Data?)? in
                        defer { try? FileManager.default.removeItem(at: video.url) }
                        guard let raw = try? Data(contentsOf: video.url), !raw.isEmpty else { return nil }
                        let ext = video.url.pathExtension.lowercased()
                        let mime = ext == "mp4" ? "video/mp4" : "video/quicktime"
                        let thumb = await Self.videoThumbnailJPEG(url: video.url)
                        return (raw, mime, "video-\(index + 1).\(ext.isEmpty ? "mov" : ext)", thumb)
                    }.value
                    if let (data, mime, name, thumb) = result {
                        if let onPickFileData {
                            onPickFileData(data, mime, name, thumb)
                        }
                    }
                } else if let rawData = try? await item.loadTransferable(type: Data.self) {
                    let jpeg = await Task.detached(priority: .userInitiated) {
                        Self.downscaledJPEG(from: rawData, maxDimension: 1600, quality: 0.75) ?? rawData
                    }.value
                    onPickPhotoData(jpeg, "photo-\(index + 1).jpg")
                }
            }
        }
    }

    private func handleImportedFiles(_ result: Result<[URL], Error>) {
        guard case .success(let urls) = result else { return }
        Task {
            for url in urls.prefix(AppStore.maxAttachmentsPerMessage) {
                let accessed = url.startAccessingSecurityScopedResource()
                let prepared = await Task.detached(priority: .userInitiated) { () -> (Data, String, String, Data?)? in
                    defer {
                        if accessed { url.stopAccessingSecurityScopedResource() }
                    }
                    guard let data = try? Data(contentsOf: url), !data.isEmpty else { return nil }
                    let name = url.lastPathComponent.isEmpty ? "file.bin" : url.lastPathComponent
                    let utType = UTType(filenameExtension: url.pathExtension)
                    let mime = utType?.preferredMIMEType ?? "application/octet-stream"
                    if mime.hasPrefix("image/") {
                        let jpeg = Self.downscaledJPEG(from: data, maxDimension: 1600, quality: 0.75) ?? data
                        return (jpeg, "image/jpeg", name, jpeg)
                    } else if mime.hasPrefix("video/") {
                        let thumb = await Self.videoThumbnailJPEG(url: url)
                        return (data, mime, name, thumb)
                    }
                    return (data, mime, name, nil)
                }.value
                if let (data, mime, name, thumb) = prepared {
                    if let onPickFileData {
                        onPickFileData(data, mime, name, thumb)
                    } else if mime.hasPrefix("image/") {
                        onPickPhotoData(data, name)
                    }
                }
            }
        }
    }

    nonisolated static func videoThumbnailJPEG(url: URL) async -> Data? {
        #if canImport(UIKit)
        let asset = AVURLAsset(url: url)
        let gen = AVAssetImageGenerator(asset: asset)
        gen.appliesPreferredTrackTransform = true
        gen.maximumSize = CGSize(width: 320, height: 320)
        guard let result = try? await gen.image(at: CMTime(seconds: 0.1, preferredTimescale: 600)) else {
            return nil
        }
        return UIImage(cgImage: result.image).jpegData(compressionQuality: 0.72)
        #else
        return nil
        #endif
    }

    private func triggerHaptic(_ style: UIImpactFeedbackGenerator.FeedbackStyle) {
        #if canImport(UIKit)
        UIImpactFeedbackGenerator(style: style).impactOccurred()
        #endif
    }

    private func dismissKeyboard() {
        #if canImport(UIKit)
        let resigned = UIApplication.shared.sendAction(
            #selector(UIResponder.resignFirstResponder),
            to: nil,
            from: nil,
            for: nil
        )
        if resigned {
            triggerHaptic(.light)
        }
        #endif
    }

    private static func shortModelName(_ label: String) -> String {
        // Strip trailing parenthesized effort "(Medium)" when effort is already shown alongside.
        if let idx = label.range(of: " (") {
            return String(label[..<idx.lowerBound])
        }
        return label
    }

    nonisolated public static func downscaledJPEG(from data: Data, maxDimension: CGFloat = 1600, quality: CGFloat = 0.75) -> Data? {
        #if canImport(UIKit)
        guard let img = UIImage(data: data) else { return nil }
        let size = img.size
        let longest = max(size.width, size.height)
        guard longest > 0 else { return img.jpegData(compressionQuality: quality) }
        if longest <= maxDimension {
            return img.jpegData(compressionQuality: quality)
        }
        let scale = maxDimension / longest
        let targetSize = CGSize(width: floor(size.width * scale), height: floor(size.height * scale))
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1.0
        let renderer = UIGraphicsImageRenderer(size: targetSize, format: format)
        let resized = renderer.image { _ in
            img.draw(in: CGRect(origin: .zero, size: targetSize))
        }
        return resized.jpegData(compressionQuality: quality)
        #else
        return data
        #endif
    }
}


// MARK: - Clipboard Items That Attach as Files

/// Decides whether a clipboard item is a file to attach, as opposed to text to insert.
enum ClipboardAttachables {
    /// The type to load when a clipboard item should be attached as a file, or nil when the
    /// item is text, a link, or something the composer already handles (images, video, PDF,
    /// file URLs). An item that offers any text or URL form is treated as text, so copying a
    /// paragraph from a web page never turns into an attachment.
    nonisolated static func fileTypeIdentifier(in registeredTypeIdentifiers: [String]) -> String? {
        let types = registeredTypeIdentifiers.map { ($0, UTType($0)) }
        let isTextLike = types.contains { _, type in
            guard let type else { return false }
            return type.conforms(to: .text) || type.conforms(to: .url)
        }
        guard !isTextLike else { return nil }
        return types.first { id, type in
            guard let type else { return !id.hasPrefix("com.apple.") }
            if type.conforms(to: .image) || type.conforms(to: .movie) || type.conforms(to: .video)
                || type.conforms(to: .pdf) || type.conforms(to: .fileURL) {
                return false
            }
            return type.conforms(to: .data) || type.conforms(to: .item) || id.hasPrefix("dyn.")
        }?.0
    }

    /// A file name for a pasted item: the name the source app suggested, with the extension
    /// its type implies when the name has none.
    nonisolated static func fileName(suggested: String?, typeIdentifier: String, fallbackURL: URL?, index: Int) -> String {
        let trimmed = suggested?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var base = trimmed.isEmpty ? (fallbackURL?.deletingPathExtension().lastPathComponent ?? "") : trimmed
        if base.isEmpty { base = "pasted-file-\(index + 1)" }
        base = base.replacingOccurrences(of: "/", with: "-")
        if !(base as NSString).pathExtension.isEmpty { return base }
        let ext = UTType(typeIdentifier)?.preferredFilenameExtension
            ?? fallbackURL?.pathExtension
            ?? ""
        return ext.isEmpty ? base : "\(base).\(ext)"
    }
}

// MARK: - Paste-Aware Auto-Sizing Composer Input (Supports Pasting Images, Videos, Files & Text)

#if canImport(UIKit)
private final class SHPasteInterceptingTextView: UITextView, UIGestureRecognizerDelegate {
    var onPasteMedia: (() -> Void)?

    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        let swipeDown = UISwipeGestureRecognizer(target: self, action: #selector(handleSwipeDownToDismiss))
        swipeDown.direction = .down
        swipeDown.delegate = self
        addGestureRecognizer(swipeDown)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    @objc private func handleSwipeDownToDismiss() {
        guard isFirstResponder, !isScrollEnabled || contentOffset.y <= 1 else { return }
        resignFirstResponder()
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        true
    }

    private func clipboardHasAttachableMedia() -> Bool {
        let pb = UIPasteboard.general
        if pb.hasImages { return true }
        return pb.itemProviders.contains { prov in
            prov.hasItemConformingToTypeIdentifier(UTType.image.identifier)
                || prov.hasItemConformingToTypeIdentifier(UTType.movie.identifier)
                || prov.hasItemConformingToTypeIdentifier(UTType.video.identifier)
                || prov.hasItemConformingToTypeIdentifier(UTType.pdf.identifier)
                || prov.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier)
                || ClipboardAttachables.fileTypeIdentifier(in: prov.registeredTypeIdentifiers) != nil
        }
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(paste(_:)) && clipboardHasAttachableMedia() {
            return true
        }
        return super.canPerformAction(action, withSender: sender)
    }

    override func paste(_ sender: Any?) {
        if clipboardHasAttachableMedia(), let onPasteMedia {
            onPasteMedia()
            return
        }
        super.paste(sender)
    }
}

private struct SHPasteableTextInput: View {
    @Binding var text: String
    let placeholder: String
    /// While a transcription is in flight the text cannot be edited and a dot spinner shows.
    var isLocked: Bool = false
    var scrollToEndToken: Int = 0
    var focusToken: Int = 0
    let onPasteMedia: () -> Void
    @State private var measuredHeight: CGFloat = 22

    var body: some View {
        VStack(alignment: .leading, spacing: SHSpacing.xs) {
            ZStack(alignment: .topLeading) {
                if text.isEmpty && !isLocked {
                    Text(placeholder)
                        .font(SHTypography.body)
                        .foregroundStyle(SHColor.inkFaint)
                        .allowsHitTesting(false)
                }
                // The text view stays mounted in every state. Recreating it (as an earlier version
                // did when dictation started from an empty composer) left its measured height stale,
                // so the dictated text drew over the attachments and the toolbar.
                SHPasteableTextViewRepresentable(
                    text: $text,
                    measuredHeight: $measuredHeight,
                    isLocked: isLocked,
                    scrollToEndToken: scrollToEndToken,
                    focusToken: focusToken,
                    onPasteMedia: onPasteMedia
                )
                .frame(height: measuredHeight)
                .clipped()
                .opacity(isLocked ? 0.6 : 1)
                if text.isEmpty && isLocked {
                    SHDotSpinner(tint: SHColor.inkMuted)
                        .frame(height: 22, alignment: .leading)
                        .allowsHitTesting(false)
                        .accessibilityLabel("Transcribing")
                        .accessibilityIdentifier("composer.transcribing")
                }
            }
            if isLocked && !text.isEmpty {
                SHDotSpinner(tint: SHColor.inkMuted)
                    .frame(height: 12, alignment: .leading)
                    .accessibilityLabel("Transcribing")
                    .accessibilityIdentifier("composer.transcribing")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct SHPasteableTextViewRepresentable: UIViewRepresentable {
    @Binding var text: String
    @Binding var measuredHeight: CGFloat
    var isLocked: Bool = false
    var scrollToEndToken: Int = 0
    var focusToken: Int = 0
    let onPasteMedia: () -> Void

    private static let minHeight: CGFloat = 22
    private static let maxHeight: CGFloat = 112

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeUIView(context: Context) -> SHPasteInterceptingTextView {
        let tv = SHPasteInterceptingTextView()
        tv.delegate = context.coordinator
        tv.onPasteMedia = onPasteMedia
        tv.backgroundColor = .clear
        tv.font = UIFont.preferredFont(forTextStyle: .body)
        tv.textColor = UIColor(SHColor.inkPrimary)
        tv.tintColor = UIColor(SHColor.accentInfo)
        tv.keyboardAppearance = .dark
        tv.textContainerInset = .zero
        tv.textContainer.lineFragmentPadding = 0
        tv.isScrollEnabled = false
        tv.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        tv.accessibilityIdentifier = "composer.input"
        tv.text = text
        return tv
    }

    func updateUIView(_ uiView: SHPasteInterceptingTextView, context: Context) {
        uiView.onPasteMedia = onPasteMedia
        context.coordinator.parent = self
        if uiView.text != text && uiView.markedTextRange == nil {
            uiView.text = text
        }
        recalcHeight(uiView)
        if context.coordinator.lastFocusToken != focusToken {
            context.coordinator.lastFocusToken = focusToken
            if !isLocked && !uiView.isFirstResponder {
                DispatchQueue.main.async {
                    uiView.becomeFirstResponder()
                }
            }
        }
        if context.coordinator.lastScrollToEndToken != scrollToEndToken {
            context.coordinator.lastScrollToEndToken = scrollToEndToken
            // After the layout pass that sizes the grown text, put the caret at the end and show it.
            DispatchQueue.main.async {
                let end = uiView.endOfDocument
                uiView.selectedTextRange = uiView.textRange(from: end, to: end)
                let length = (uiView.text as NSString).length
                uiView.scrollRangeToVisible(NSRange(location: max(0, length - 1), length: length > 0 ? 1 : 0))
            }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: SHPasteInterceptingTextView, context: Context) -> CGSize? {
        let width = proposal.width ?? uiView.bounds.width
        guard width > 10 else { return nil }
        let fitting = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        let clamped = min(Self.maxHeight, max(Self.minHeight, ceil(fitting.height)))
        uiView.isScrollEnabled = fitting.height > Self.maxHeight + 1
        // Keep the SwiftUI frame in step with what the text needs, even when the text changed
        // before the view had a width (recalcHeight cannot measure then).
        if abs(measuredHeight - clamped) > 0.5 {
            DispatchQueue.main.async { measuredHeight = clamped }
        }
        return CGSize(width: width, height: clamped)
    }

    private func recalcHeight(_ tv: UITextView) {
        let width = tv.bounds.width
        guard width > 10 else { return }
        let fitting = tv.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        let clamped = min(Self.maxHeight, max(Self.minHeight, ceil(fitting.height)))
        tv.isScrollEnabled = fitting.height > Self.maxHeight + 1
        if abs(measuredHeight - clamped) > 0.5 {
            DispatchQueue.main.async {
                measuredHeight = clamped
            }
        }
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: SHPasteableTextViewRepresentable
        var lastScrollToEndToken: Int
        var lastFocusToken: Int

        init(_ parent: SHPasteableTextViewRepresentable) {
            self.parent = parent
            self.lastScrollToEndToken = parent.scrollToEndToken
            self.lastFocusToken = parent.focusToken
        }

        /// Typing is refused while a transcription is in flight; the keyboard stays up.
        func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            !parent.isLocked
        }

        func textViewDidChange(_ textView: UITextView) {
            let next = textView.text ?? ""
            if parent.text != next {
                parent.text = next
            }
            parent.recalcHeight(textView)
        }
    }
}
#else
private struct SHPasteableTextInput: View {
    @Binding var text: String
    let placeholder: String
    let onPasteMedia: () -> Void
    var body: some View {
        TextField(placeholder, text: $text, axis: .vertical)
            .lineLimit(1...5)
            .font(SHTypography.body)
            .foregroundStyle(SHColor.inkPrimary)
    }
}
#endif

/// Debounces the composer's Send <-> Stop button transitions so brief host activity
/// gaps right after sending or between tool calls never flash Stop -> Send -> Stop.
public struct ComposerStopButtonPolicy: Sendable, Equatable {
    public static let postSendHoldSeconds: TimeInterval = 3.0
    public static let idleDebounceSeconds: TimeInterval = 1.4

    public enum Action: Equatable, Sendable {
        case holdStop
        case showSendImmediately
        case debounceBackToSend(delay: TimeInterval)
        case staySend
    }

    public static func nextAction(
        currentlyShowingStop: Bool,
        rawWantsStop: Bool,
        hasContentOrDictating: Bool,
        now: Date,
        postSendHoldUntil: Date
    ) -> Action {
        if hasContentOrDictating {
            return currentlyShowingStop ? .showSendImmediately : .staySend
        }
        if rawWantsStop {
            return .holdStop
        }
        guard currentlyShowingStop else {
            return .staySend
        }
        let remainingHold = max(0, postSendHoldUntil.timeIntervalSince(now))
        return .debounceBackToSend(delay: max(remainingHold, idleDebounceSeconds))
    }
}

/// Pure rules for combining dictated text with the composer, kept out of the view for testing.
enum ComposerDictation {
    static func appending(_ spoken: String, to text: String) -> String {
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return spoken
        }
        return text.hasSuffix(" ") || text.hasSuffix("\n") ? text + spoken : text + " " + spoken
    }

    /// After send was tapped during dictation: send only when the transcription did not fail
    /// and there is something to send.
    static func shouldSendAfterFinalizing(text: String, hasAttachments: Bool, errorMessage: String?) -> Bool {
        guard errorMessage == nil else { return false }
        return hasAttachments || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

/// Pure geometry & level-mapping constants for the circular constant-width dictation gauges.
enum SHCircularGaugeMetrics {
    /// Bottom-left start angle (~7:30 on a clock face in SwiftUI's y-down coordinates).
    static let startAngleDegrees: Double = 135
    /// 270° symmetric clockwise sweep over 12 o'clock to bottom-right (~4:30), leaving a 90° open base.
    static let sweepAngleDegrees: Double = 270
    /// Normalized fraction of a full 360° circle spanned by the gauge track (`0.75`).
    static let sweepFraction: Double = sweepAngleDegrees / 360.0
    /// Crisp constant stroke width around the entire gauge arc.
    static let strokeWidth: CGFloat = 2.1
    /// Outer inset from the 38pt circular button rim so the gauge sits neatly tucked toward the center.
    static let outerInset: CGFloat = 4.25
    /// Inset from the button edge to the stroke centerline used by `Circle().inset(by:)`.
    static var centerlineInset: CGFloat { outerInset + strokeWidth / 2 }
    /// Duration of the brisk left-to-right upload sweep when streaming finishes almost immediately.
    static let uploadInitialSweepSeconds: Double = 0.34

    /// Maps normalized audio level (`0...1`, already dB-curved & smoothed by `DictationController`)
    /// to gauge sweep fraction (`0.06...1.0`) with a sensitive gain curve so normal clear speech
    /// reaches full sweep cleanly without requiring a loud voice.
    static func audioFillFraction(for level: CGFloat) -> Double {
        let clamped = max(0, min(1, Double(level)))
        let boosted = pow(min(1.0, clamped * 1.65), 0.82)
        return 0.06 + boosted * 0.94
    }

    /// Computes the `(from, to)` normalized trim range (`0...1` of the 270° gauge) for the
    /// subtle clockwise sheen while waiting for speech-to-text after upload reaches 100%.
    static func transcribingSheenRange(phase: Double) -> (start: Double, end: Double) {
        let wrapped = phase.truncatingRemainder(dividingBy: 1.0)
        let norm = wrapped < 0 ? wrapped + 1.0 : wrapped
        let segWidth = 0.34
        let travel = 1.0 + segWidth
        let head = norm * travel
        let start = max(0.0, min(1.0, head - segWidth))
        let end = max(0.0, min(1.0, head))
        return (start, end)
    }
}

/// Circular dictation control keeping the exact `ComposerView.controlSize` (`38×38`) circle geometry
/// across recording and upload/transcribing states: a sleek constant-width 270° circular gauge
/// tucked concentrically around the centered action glyph (`stop.fill` or `xmark`).
struct SHDictationCircularGauge: View {
    let fill: Double
    let tint: Color
    let trackTint: Color
    let centerSystemImage: String
    let centerSymbolSize: CGFloat
    let centerTint: Color
    let surfaceFill: Color
    var surfaceWash: Color? = nil
    /// When true (upload at 100%, awaiting speech-to-text), glides a bright highlight arc
    /// smoothly left-to-right across the filled gauge so it never appears frozen.
    var showsActiveSheen: Bool = false
    var fillAnimation: Animation? = .easeOut(duration: 0.14)
    var size: CGFloat = ComposerView.controlSize

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let clampedFill = max(0, min(1, fill))
        let stroke = StrokeStyle(lineWidth: SHCircularGaugeMetrics.strokeWidth, lineCap: .round)
        let inset = SHCircularGaugeMetrics.centerlineInset
        let sweep = SHCircularGaugeMetrics.sweepFraction

        TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: reduceMotion || !showsActiveSheen)) { context in
            let sheen = SHCircularGaugeMetrics.transcribingSheenRange(
                phase: context.date.timeIntervalSinceReferenceDate * 0.95
            )
            ZStack {
                if let surfaceWash {
                    Circle().fill(surfaceWash)
                }

                // Recessed 270° track
                Circle()
                    .inset(by: inset)
                    .trim(from: 0, to: sweep)
                    .stroke(trackTint, style: stroke)
                    .rotationEffect(.degrees(SHCircularGaugeMetrics.startAngleDegrees))

                // Active constant-width filled gauge arc
                Circle()
                    .inset(by: inset)
                    .trim(from: 0, to: sweep * clampedFill)
                    .stroke(tint.opacity(showsActiveSheen && !reduceMotion ? 0.45 : 1.0), style: stroke)
                    .rotationEffect(.degrees(SHCircularGaugeMetrics.startAngleDegrees))
                    .animation(fillAnimation, value: clampedFill)

                // Gliding highlight arc once upload reaches 100% while waiting on transcription
                if showsActiveSheen && !reduceMotion && sheen.end > sheen.start {
                    Circle()
                        .inset(by: inset)
                        .trim(from: sweep * sheen.start, to: sweep * sheen.end)
                        .stroke(tint, style: stroke)
                        .rotationEffect(.degrees(SHCircularGaugeMetrics.startAngleDegrees))
                }

                Image(systemName: centerSystemImage)
                    .font(.system(size: centerSymbolSize, weight: .bold))
                    .foregroundStyle(centerTint)
            }
            .frame(width: size, height: size)
            .shRaisedControl(surfaceFill, in: Circle())
        }
        .accessibilityHidden(true)
    }
}

/// Upload + transcription circular gauge sharing the exact geometry of the recording gauge.
/// Always sweeps briskly left-to-right from 0% on entry (even when live streaming already
/// uploaded 100% of audio bytes) and glides a subtle sheen while waiting on speech-to-text.
struct SHDictationUploadCircularGauge: View {
    let progress: Double
    var size: CGFloat = ComposerView.controlSize

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var displayedFill: Double = 0
    @State private var initialSweepSettled: Bool = false

    private var targetFill: Double {
        DictationController.barFillFraction(for: progress)
    }

    private var isAwaitingTranscript: Bool {
        progress >= 0.999
    }

    var body: some View {
        SHDictationCircularGauge(
            fill: displayedFill,
            tint: SHColor.accentInfo,
            trackTint: SHColor.accentInfo.opacity(0.20),
            centerSystemImage: "xmark",
            centerSymbolSize: 10,
            centerTint: SHColor.inkMuted,
            surfaceFill: SHColor.surfaceBubble,
            surfaceWash: nil,
            showsActiveSheen: isAwaitingTranscript && initialSweepSettled,
            fillAnimation: nil,
            size: size
        )
        .task {
            if reduceMotion {
                displayedFill = targetFill
                initialSweepSettled = true
                return
            }
            // Commit frame 0 at 0% on the left, then sweep smoothly clockwise to current upload progress.
            displayedFill = 0
            initialSweepSettled = false
            try? await Task.sleep(for: .milliseconds(20))
            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: SHCircularGaugeMetrics.uploadInitialSweepSeconds)) {
                displayedFill = targetFill
            }
            try? await Task.sleep(for: .milliseconds(Int(SHCircularGaugeMetrics.uploadInitialSweepSeconds * 1000)))
            guard !Task.isCancelled else { return }
            initialSweepSettled = true
        }
        .onChange(of: targetFill) { _, next in
            let clamped = max(displayedFill, next)
            if reduceMotion {
                displayedFill = clamped
            } else {
                withAnimation(.easeOut(duration: 0.20)) {
                    displayedFill = clamped
                }
            }
        }
    }
}

/// Live mic level bars shown while dictation records (retained for DesignSystem previews if referenced).
struct SHAudioLevelBars: View {
    let levels: [CGFloat]
    let tint: Color
    var height: CGFloat = 14

    var body: some View {
        HStack(alignment: .center, spacing: 2.5) {
            ForEach(Array(levels.enumerated()), id: \.offset) { _, level in
                Capsule()
                    .fill(tint)
                    .frame(width: 2, height: 3 + max(0, min(1, level)) * (height - 3))
            }
        }
        .frame(height: height)
        .animation(.linear(duration: 0.07), value: levels)
        .accessibilityHidden(true)
    }
}

/// Compact upload + transcribing progress bar shown inside the mic pill after stopping dictation.
/// Advances smoothly as audio bytes upload, then breathes gently at 100% while waiting on speech-to-text.
struct SHDictationUploadBar: View {
    let progress: Double
    let tint: Color
    var width: CGFloat = 46
    var height: CGFloat = 4.5

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var fillFraction: Double {
        DictationController.barFillFraction(for: progress)
    }

    private var isAwaitingTranscript: Bool {
        progress >= 0.999
    }

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 20.0, paused: reduceMotion || !isAwaitingTranscript)) { context in
            let pulseOpacity: Double = {
                guard isAwaitingTranscript, !reduceMotion else { return 1.0 }
                let wave = (sin(context.date.timeIntervalSinceReferenceDate * 4.5) + 1) / 2
                return 0.58 + 0.42 * wave
            }()
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(SHColor.inkFaint.opacity(0.32))
                    .frame(width: width, height: height)
                Capsule()
                    .fill(tint)
                    .opacity(pulseOpacity)
                    .frame(width: max(height, width * CGFloat(fillFraction)), height: height)
                    .animation(.easeOut(duration: 0.16), value: fillFraction)
            }
        }
        .accessibilityHidden(true)
    }
}

/// Three small dots that brighten in turn; the "text is on its way" indicator in the composer.
struct SHDotSpinner: View {
    let tint: Color
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 20.0, paused: reduceMotion)) { context in
            let phase = context.date.timeIntervalSinceReferenceDate * 1.6
            HStack(spacing: 4) {
                ForEach(0..<3, id: \.self) { index in
                    let wave = reduceMotion ? 0.5 : (sin((phase - Double(index) * 0.22) * 2 * .pi) + 1) / 2
                    Circle()
                        .fill(tint)
                        .frame(width: 5, height: 5)
                        .opacity(0.3 + 0.7 * wave)
                }
            }
        }
    }
}

/// Stepped discrete Thinking Effort slider displayed at the top of the coalesced Model + Thinking popover.
public struct SHThinkingEffortSlider: View {
    public let levels: [String]
    public let selectedLevel: String?
    public let accentColor: Color
    public let onSelect: (String) -> Void

    @State private var lastHapticIndex: Int?

    public init(
        levels: [String],
        selectedLevel: String?,
        accentColor: Color,
        onSelect: @escaping (String) -> Void
    ) {
        self.levels = levels
        self.selectedLevel = selectedLevel
        self.accentColor = accentColor
        self.onSelect = onSelect
    }

    public nonisolated static func displayName(for level: String) -> String {
        switch level.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "none": return "Off"
        case "off": return "Off"
        case "minimal": return "Minimal"
        case "low": return "Low"
        case "medium": return "Medium"
        case "high": return "High"
        case "xhigh": return "XHigh"
        case "max": return "Max"
        case "ultra": return "Ultra"
        case "persistent": return "Persistent"
        default: return level.capitalized
        }
    }

    public nonisolated static func compactStopLabel(for level: String, totalStops: Int) -> String {
        let lower = level.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch lower {
        case "none", "off": return "Off"
        case "minimal": return totalStops >= 5 ? "Min" : "Minimal"
        case "low": return "Low"
        case "medium": return totalStops >= 4 ? "Med" : "Medium"
        case "high": return "High"
        case "xhigh": return totalStops >= 6 ? "XH" : "XHigh"
        case "max": return "Max"
        case "ultra": return totalStops >= 6 ? "Ult" : "Ultra"
        case "persistent": return totalStops >= 6 ? "Pers" : "Persist"
        default: return level.capitalized
        }
    }

    /// Leading x of a stop label: the first and last labels are flush with the row's ends, and a
    /// middle label is centred on its dot at `stopX`, kept inside the row.
    public nonisolated static func stopLabelLeading(
        index: Int, count: Int, stopX: CGFloat, labelWidth: CGFloat, rowWidth: CGFloat
    ) -> CGFloat {
        let maxLeading = max(0, rowWidth - labelWidth)
        if index == 0 { return 0 }
        if index == count - 1 { return maxLeading }
        return min(max(stopX - labelWidth / 2, 0), maxLeading)
    }

    /// Maps a horizontal touch location inside `trackWidth` to the nearest discrete stop index.
    public nonisolated static func nearestStopIndex(x: CGFloat, trackWidth: CGFloat, count: Int) -> Int {
        guard count > 1, trackWidth > 0 else { return 0 }
        let clamped = min(max(x, 0), trackWidth)
        let ratio = clamped / trackWidth
        return min(count - 1, max(0, Int((ratio * CGFloat(count - 1)).rounded())))
    }

    private var selectedIndex: Int {
        guard !levels.isEmpty else { return 0 }
        if let sel = selectedLevel?.lowercased(),
           let idx = levels.firstIndex(where: { $0.lowercased() == sel }) {
            return idx
        }
        return 0
    }

    private var isOffSelection: Bool {
        guard let lvl = selectedLevel?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() else {
            return false
        }
        return lvl == "none" || lvl == "off"
    }

    private var isExtremeSelection: Bool {
        guard let lvl = selectedLevel?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() else {
            return false
        }
        return lvl == "max" || lvl == "ultra"
    }

    public var body: some View {
        let count = levels.count
        let idx = selectedIndex
        let trackHeight: CGFloat = 32
        let inset: CGFloat = 3
        let knobDiameter: CGFloat = trackHeight - inset * 2
        let knobRadius: CGFloat = knobDiameter / 2
        let travelPadding: CGFloat = inset + knobRadius
        let activeFillTint: Color = isExtremeSelection
            ? SHColor.statusWarning.opacity(0.78)
            : accentColor.opacity(0.76)

        VStack(spacing: 6) {
            GeometryReader { geo in
                let trackWidth = max(trackHeight, geo.size.width)
                let usableWidth = max(1, trackWidth - travelPadding * 2)
                let fraction: CGFloat = count > 1 ? CGFloat(idx) / CGFloat(count - 1) : 1.0
                let thumbX = travelPadding + usableWidth * fraction
                let fillWidth: CGFloat = isOffSelection ? 0 : min(trackWidth, thumbX + knobRadius + inset)

                ZStack(alignment: .leading) {
                    // Recessed Obsidian switch trough (clear right side)
                    Capsule()
                        .fill(
                            SHColor.surfaceCode
                                .shadow(.inner(color: .black.opacity(0.26), radius: 1.5, y: 0.75))
                        )
                        .frame(width: trackWidth, height: trackHeight)

                    // Switch-style filled area to the left of (and wrapping) the knob
                    Capsule()
                        .fill(
                            activeFillTint
                                .shadow(.inner(color: .black.opacity(0.10), radius: 1, y: 0.5))
                        )
                        .frame(width: max(trackHeight, fillWidth), height: trackHeight)
                        .opacity(isOffSelection ? 0 : 1)
                        .animation(.spring(response: 0.22, dampingFraction: 0.86), value: "\(idx)/\(count)")

                    // Discrete stop ticks recessed along the trough
                    if count > 1 {
                        ForEach(0..<count, id: \.self) { stop in
                            if stop != idx {
                                let stopFraction = CGFloat(stop) / CGFloat(count - 1)
                                let stopX = travelPadding + usableWidth * stopFraction
                                Circle()
                                    .fill(stop < idx && !isOffSelection
                                        ? Color.white.opacity(0.36)
                                        : SHColor.inkFaint.opacity(0.45))
                                    .frame(width: 4.5, height: 4.5)
                                    .position(x: stopX, y: trackHeight / 2)
                            }
                        }
                    }

                    // Subtle recessed inner rim (dark top bevel, faint bottom catch-light)
                    Capsule()
                        .strokeBorder(
                            LinearGradient(
                                colors: [
                                    Color.black.opacity(0.16),
                                    Color.clear,
                                    Color.white.opacity(0.04),
                                ],
                                startPoint: .top,
                                endPoint: .bottom
                            ),
                            lineWidth: 0.75
                        )
                        .frame(width: trackWidth, height: trackHeight)
                        .allowsHitTesting(false)

                    // Elevated iOS-switch-style circular thumb
                    Circle()
                        .fill(
                            SHColor.porcelain
                                .shadow(.inner(color: .white.opacity(0.65), radius: 0.5, y: 0.75))
                        )
                        .frame(width: knobDiameter, height: knobDiameter)
                        .overlay(
                            Circle()
                                .strokeBorder(Color.black.opacity(0.08), lineWidth: 0.5)
                        )
                        .shadow(color: Color.black.opacity(0.14), radius: 1.25, y: 0.5)
                        .position(x: thumbX, y: trackHeight / 2)
                        .animation(.spring(response: 0.22, dampingFraction: 0.86), value: "\(idx)/\(count)")
                }
                .clipShape(Capsule())
                .frame(width: trackWidth, height: trackHeight)
                .contentShape(Rectangle())
                .gesture(
                    DragGesture(minimumDistance: 0)
                        .onChanged { value in
                            guard count > 1 else { return }
                            let next = Self.nearestStopIndex(
                                x: value.location.x - travelPadding,
                                trackWidth: usableWidth,
                                count: count
                            )
                            if next != lastHapticIndex && next != idx {
                                lastHapticIndex = next
                                #if canImport(UIKit)
                                UISelectionFeedbackGenerator().selectionChanged()
                                #endif
                                onSelect(levels[next])
                            } else if lastHapticIndex == nil && next != idx {
                                lastHapticIndex = next
                                #if canImport(UIKit)
                                UISelectionFeedbackGenerator().selectionChanged()
                                #endif
                                onSelect(levels[next])
                            }
                        }
                        .onEnded { _ in
                            lastHapticIndex = nil
                        }
                )
            }
            .frame(height: trackHeight)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Thinking effort")
            .accessibilityValue(selectedLevel.map(Self.displayName(for:)) ?? "")
            .accessibilityIdentifier("composer.thinking.slider")
            .accessibilityAdjustableAction { direction in
                guard count > 1 else { return }
                switch direction {
                case .increment:
                    let next = min(count - 1, idx + 1)
                    if next != idx { onSelect(levels[next]) }
                case .decrement:
                    let next = max(0, idx - 1)
                    if next != idx { onSelect(levels[next]) }
                @unknown default:
                    break
                }
            }

            // Tappable stop labels: the end labels sit flush with the track's ends, and each middle
            // label is centred under its own dot (pulled in only if it would run past an end).
            GeometryReader { geo in
                let rowWidth = max(trackHeight, geo.size.width)
                let usableWidth = max(1, rowWidth - travelPadding * 2)
                ZStack(alignment: .topLeading) {
                    ForEach(Array(levels.enumerated()), id: \.element) { offset, level in
                        let isSelected = offset == idx
                        let stopX = travelPadding + usableWidth * (count > 1 ? CGFloat(offset) / CGFloat(count - 1) : 0)
                        Button {
                            if offset != idx {
                                #if canImport(UIKit)
                                UISelectionFeedbackGenerator().selectionChanged()
                                #endif
                                onSelect(level)
                            }
                        } label: {
                            Text(Self.compactStopLabel(for: level, totalStops: count))
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(isSelected ? SHColor.inkPrimary : SHColor.inkFaint)
                                .lineLimit(1)
                                .fixedSize()
                                .frame(height: 18)
                                .contentShape(Rectangle().inset(by: -6))
                        }
                        .buttonStyle(.plain)
                        .alignmentGuide(.leading) { d in
                            -Self.stopLabelLeading(
                                index: offset, count: count, stopX: stopX, labelWidth: d.width, rowWidth: rowWidth
                            )
                        }
                        .accessibilityIdentifier("thinking.stop.\(level.lowercased())")
                    }
                }
                .frame(width: rowWidth, height: 18, alignment: .topLeading)
            }
            .frame(height: 18)
        }
        .frame(height: trackHeight + 6 + 18)
    }
}

/// Coalesced model & thinking-effort selector shared by the live chat composer and the new-thread composer.
///
/// Presents a compact floating Obsidian popover anchored directly above the composer pill, featuring
/// a tactile Thinking Effort slider at the top (whenever the selected model supports thinking levels)
/// and a clean scrollable model list underneath.
///
/// It is `Equatable` on its data only and used with `.equatable()` so background host refreshes
/// never tear down or jump an open popover.
struct SHModelEffortMenu: View, Equatable {
    struct ModelItem: Equatable, Identifiable {
        let id: String
        let label: String
        let isSelected: Bool
        /// Thinking effort levels offered by this model (already filtered by policy).
        /// When nil, falls back to the menu's top-level `efforts`.
        let efforts: [String]?
        /// Default thinking effort to select when switching to this model without a compatible draft.
        let defaultEffort: String?

        init(
            id: String,
            label: String,
            isSelected: Bool,
            efforts: [String]? = nil,
            defaultEffort: String? = nil
        ) {
            self.id = id
            self.label = label
            self.isSelected = isSelected
            self.efforts = efforts
            self.defaultEffort = defaultEffort
        }
    }

    struct EffortItem: Equatable {
        let level: String
        let isSelected: Bool
    }

    enum CommitAction: Equatable {
        case modelAndEffort(modelId: String, effort: String?)
        case effortOnly(String)
    }

    let models: [ModelItem]
    let efforts: [EffortItem]
    let harness: HarnessKind
    let title: String
    let effortLabel: String?
    let accessibilityText: String
    let identifier: String
    let onSelectModel: (String) -> Void
    let onSelectEffort: (String) -> Void
    var onCommitModelAndEffort: ((String, String?) -> Void)? = nil

    @State private var isPopoverPresented: Bool = false
    /// Frozen snapshot captured when the popover opens so background host refreshes/SSE events
    /// can never mutate, flicker, or bounce an open menu. All changes stay local until dismiss.
    @State private var hasActiveDraftSession: Bool = false
    @State private var frozenModels: [ModelItem] = []
    @State private var frozenEfforts: [EffortItem] = []
    @State private var frozenTitle: String = ""
    @State private var frozenEffortLabel: String? = nil
    @State private var initialModelId: String? = nil
    @State private var initialEffort: String? = nil
    /// The popover's pending choices. The popover's content observes this object itself, so
    /// it redraws on a pick even when the system does not refresh it from the presenting view.
    @StateObject private var draft = SHModelEffortDraft()
    /// True from the moment the popover starts closing, so the chip un-presses and shows the
    /// committed values at once instead of after the dismissal animation.
    @State private var isClosing = false

    private var draftEffort: String? {
        get { draft.effort }
        nonmutating set { draft.effort = newValue }
    }
    private var pendingPickedModelId: String? {
        get { draft.pickedModelId }
        nonmutating set { draft.pickedModelId = newValue }
    }

    nonisolated static func == (lhs: SHModelEffortMenu, rhs: SHModelEffortMenu) -> Bool {
        lhs.models == rhs.models
            && lhs.efforts == rhs.efforts
            && lhs.harness == rhs.harness
            && lhs.title == rhs.title
            && lhs.effortLabel == rhs.effortLabel
            && lhs.accessibilityText == rhs.accessibilityText
            && lhs.identifier == rhs.identifier
    }

    /// Returns the ordered thinking effort levels available for `modelId` within `models`,
    /// falling back to `fallbackEfforts` when a `ModelItem` does not supply per-model levels.
    nonisolated static func resolvedEfforts(
        for modelId: String?,
        in models: [ModelItem],
        fallbackEfforts: [EffortItem]
    ) -> [String] {
        if let modelId,
           let item = models.first(where: { $0.id == modelId }),
           let modelEfforts = item.efforts {
            return modelEfforts
        }
        return fallbackEfforts.map(\.level)
    }

    /// Resolves the active thinking effort when switching to `modelId` inside the open popover.
    /// Returns `nil` when the picked model supports no thinking levels; otherwise keeps
    /// `preferredEffort` if supported by that model, else falls back to the model's default.
    nonisolated static func resolvedDraftEffort(
        for modelId: String?,
        in models: [ModelItem],
        fallbackEfforts: [EffortItem],
        preferredEffort: String?
    ) -> String? {
        let levels = resolvedEfforts(for: modelId, in: models, fallbackEfforts: fallbackEfforts)
        guard !levels.isEmpty else { return nil }
        if let preferredEffort,
           let match = levels.first(where: { $0.lowercased() == preferredEffort.lowercased() }) {
            return match
        }
        if let modelId,
           let itemDefault = models.first(where: { $0.id == modelId })?.defaultEffort,
           let match = levels.first(where: { $0.lowercased() == itemDefault.lowercased() }) {
            return match
        }
        return levels.last
    }

    /// Computes the single commit action to dispatch when the popover closes, or `nil` when
    /// the user dismissed without changing either model or effort.
    nonisolated static func resolveCommit(
        initialModelId: String?,
        pickedModelId: String?,
        initialEffort: String?,
        draftEffort: String?
    ) -> CommitAction? {
        let effortChanged: Bool = {
            switch (initialEffort?.lowercased(), draftEffort?.lowercased()) {
            case (nil, nil): return false
            case let (a?, b?): return a != b
            default: return true
            }
        }()
        if let pickedModelId {
            let modelChanged = pickedModelId != initialModelId
            if modelChanged {
                return .modelAndEffort(modelId: pickedModelId, effort: draftEffort)
            }
            if effortChanged, let draftEffort {
                return .effortOnly(draftEffort)
            }
            return nil
        }
        if effortChanged, let draftEffort {
            return .effortOnly(draftEffort)
        }
        return nil
    }

    private var liveActiveEffortLevel: String? {
        efforts.first(where: { $0.isSelected })?.level ?? efforts.first?.level
    }

    private var displayedModels: [ModelItem] {
        hasActiveDraftSession ? frozenModels : models
    }

    private var displayedEfforts: [EffortItem] {
        hasActiveDraftSession ? frozenEfforts : efforts
    }

    private var accentColor: Color {
        harness.harnessGroup.map(SHColor.harness) ?? SHColor.accentPrimary
    }

    private func beginDraftSession() {
        frozenModels = models
        frozenEfforts = efforts
        frozenTitle = title
        frozenEffortLabel = effortLabel
        initialModelId = models.first(where: { $0.isSelected })?.id
        initialEffort = liveActiveEffortLevel
        draftEffort = liveActiveEffortLevel
        draft.preferredEffort = liveActiveEffortLevel
        pendingPickedModelId = nil
        hasActiveDraftSession = true
    }

    private func commitDraftSession() {
        guard hasActiveDraftSession else { return }
        let action = Self.resolveCommit(
            initialModelId: initialModelId,
            pickedModelId: pendingPickedModelId,
            initialEffort: initialEffort,
            draftEffort: draftEffort
        )
        hasActiveDraftSession = false
        pendingPickedModelId = nil

        guard let action else { return }
        switch action {
        case .modelAndEffort(let modelId, let effort):
            if let onCommitModelAndEffort {
                onCommitModelAndEffort(modelId, effort)
            } else {
                onSelectModel(modelId)
                if let effort, effort.lowercased() != initialEffort?.lowercased() {
                    onSelectEffort(effort)
                }
            }
        case .effortOnly(let effort):
            onSelectEffort(effort)
        }
    }
    var body: some View {
        // While the popover is open the chip shows the pending pick and thinking level; they are
        // committed when the popover closes.
        let pickedLabel = pendingPickedModelId.flatMap { id in frozenModels.first(where: { $0.id == id })?.label }
        let pillTitle = hasActiveDraftSession ? (pickedLabel ?? frozenTitle) : title
        let pillEffort: String? = {
            guard hasActiveDraftSession else { return effortLabel }
            let activeId = pendingPickedModelId ?? initialModelId
            let activeLevels = Self.resolvedEfforts(
                for: activeId,
                in: frozenModels,
                fallbackEfforts: frozenEfforts
            )
            guard !activeLevels.isEmpty else { return nil }
            return draftEffort.map(SHThinkingEffortSlider.displayName(for:))
        }()

        Button {
            #if canImport(UIKit)
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            #endif
            if !isPopoverPresented {
                beginDraftSession()
                isClosing = false
                isPopoverPresented = true
            } else {
                isPopoverPresented = false
            }
        } label: {
            HStack(spacing: 6) {
                HarnessLogoView(harness: harness, size: 14.5)
                Text(pillTitle)
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(SHColor.inkPrimary)
                    .lineLimit(1)
                if let pillEffort, !pillEffort.isEmpty {
                    Text(pillEffort)
                        .font(.system(size: 13.5, weight: .regular))
                        .foregroundStyle(SHColor.inkMuted)
                        .lineLimit(1)
                }
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(SHColor.inkFaint)
            }
            .padding(.horizontal, 13)
            .frame(height: ComposerView.controlSize)
        }
        .buttonStyle(SHControlPressStyle(fill: SHColor.surfaceBubble, shape: Capsule(), isOn: isPopoverPresented && !isClosing))
        .accessibilityLabel(accessibilityText)
        .accessibilityValue([pillTitle, pillEffort ?? ""].filter { !$0.isEmpty }.joined(separator: " "))
        .accessibilityIdentifier(identifier)
        .popover(
            isPresented: $isPopoverPresented,
            attachmentAnchor: .rect(.rect(CGRect(x: 56, y: 0, width: 1, height: ComposerView.controlSize))),
            arrowEdge: .bottom
        ) {
            popoverContent
                .presentationCompactAdaptation(.popover)
                // No presentationBackground: the system's glass fills the panel and its arrow alike,
                // so the two read as one shape.
        }
        .onChange(of: isPopoverPresented) { _, presented in
            if !presented {
                commitDraftSession()
                isClosing = false
            }
        }
    }

    private var popoverContent: some View {
        SHModelEffortPopoverBody(
            draft: draft,
            activeModels: displayedModels,
            activeEfforts: displayedEfforts,
            initialModelId: initialModelId,
            accentColor: accentColor,
            onWillClose: {
                isClosing = true
                commitDraftSession()
            }
        )
    }
}
/// The model and Thinking popover's content. It observes the draft itself, so a pick or a slider
/// move redraws it directly — including showing, hiding, or updating the thinking slider live
/// when the user switches between models with different thinking levels.
struct SHModelEffortPopoverBody: View {
    @ObservedObject var draft: SHModelEffortDraft
    @Namespace private var selectionNamespace
    let activeModels: [SHModelEffortMenu.ModelItem]
    let activeEfforts: [SHModelEffortMenu.EffortItem]
    let initialModelId: String?
    let accentColor: Color
    /// Called when the popover starts to close (before its dismissal animation).
    let onWillClose: () -> Void

    static let popoverWidth: CGFloat = 296

    var body: some View {
        let activeModelId = draft.pickedModelId ?? initialModelId
        let currentLevels = SHModelEffortMenu.resolvedEfforts(
            for: activeModelId,
            in: activeModels,
            fallbackEfforts: activeEfforts
        )
        let hasThinking = !currentLevels.isEmpty
        let activeEffort = draft.effort
        let rowHeight: CGFloat = 46
        let listHeight = min(CGFloat(max(1, activeModels.count)) * rowHeight - 2 + SHPopoverRowMetrics.bottomInset, 330)
        // Deterministic height independent of the active effort label so moving the slider
        // never alters preferredContentSize or triggers any popover resize/reflow.
        let thinkingSectionHeight: CGFloat = hasThinking ? (14 + 56) : 0
        // The model list needs no heading; a little space separates it from the Thinking section
        // (and equals `bottomInset` when no slider sits above the list).
        let modelHeaderHeight: CGFloat = SHPopoverRowMetrics.bottomInset
        let totalHeight = thinkingSectionHeight + modelHeaderHeight + listHeight

        return VStack(alignment: .leading, spacing: 0) {
            if hasThinking {
                VStack(alignment: .leading, spacing: 0) {
                    SHThinkingEffortSlider(
                        levels: currentLevels,
                        selectedLevel: activeEffort,
                        accentColor: accentColor,
                        onSelect: { level in
                            draft.effort = level
                            draft.preferredEffort = level
                        }
                    )
                }
                .padding(.horizontal, 17)
                .padding(.top, 14)
                .transition(.opacity.combined(with: .move(edge: .top)))
            }

            VStack(alignment: .leading, spacing: 0) {
                Color.clear.frame(height: modelHeaderHeight)

                ScrollViewReader { proxy in
                    ScrollView {
                        VStack(spacing: 2) {
                            ForEach(activeModels) { item in
                                Button {
                                    #if canImport(UIKit)
                                    UISelectionFeedbackGenerator().selectionChanged()
                                    #endif
                                    // The popover stays open so the slider immediately reflects the
                                    // picked model's thinking levels; both are committed on dismiss.
                                    let nextEffort = SHModelEffortMenu.resolvedDraftEffort(
                                        for: item.id,
                                        in: activeModels,
                                        fallbackEfforts: activeEfforts,
                                        preferredEffort: draft.preferredEffort
                                    )
                                    withAnimation(.spring(response: 0.30, dampingFraction: 0.86)) {
                                        draft.pickedModelId = item.id
                                        draft.effort = nextEffort
                                    }
                                } label: {
                                    let isChecked = activeModelId == item.id
                                    HStack(spacing: 10) {
                                        Text(item.label)
                                            .font(.system(size: 14.5, weight: isChecked ? .semibold : .regular))
                                            .foregroundStyle(isChecked ? SHColor.inkPrimary : SHColor.inkSecondary)
                                            .lineLimit(1)
                                            .animation(.easeOut(duration: 0.24), value: isChecked)
                                        Spacer(minLength: 8)
                                        if isChecked {
                                            Image(systemName: "checkmark")
                                                .font(.system(size: 13, weight: .semibold))
                                                .foregroundStyle(accentColor)
                                        }
                                    }
                                    .padding(.horizontal, 12)
                                    .frame(height: rowHeight - 2)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background {
                                        // One highlight that slides from row to row, its corners concentric
                                        // with the popover's wherever it sits.
                                        if isChecked {
                                            SHPopoverRowHighlight(
                                                isFirst: !hasThinking && item.id == activeModels.first?.id,
                                                isLast: item.id == activeModels.last?.id
                                            )
                                            .matchedGeometryEffect(id: "model-selection", in: selectionNamespace)
                                        }
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .id(item.id)
                                .accessibilityAddTraits(activeModelId == item.id ? .isSelected : [])
                                .accessibilityIdentifier("model.option.\(item.id)")
                            }
                        }
                        // The last row sits the same 6pt from the bottom edge as from the sides,
                        // so its corners follow the popover's.
                        .padding(.horizontal, SHPopoverRowMetrics.sideInset)
                        .padding(.bottom, SHPopoverRowMetrics.bottomInset)
                    }
                    .frame(height: listHeight)
                    .onAppear {
                        if let active = activeModels.first(where: { $0.isSelected }) {
                            proxy.scrollTo(active.id, anchor: .center)
                        }
                    }
                }
            }
        }
        .frame(width: Self.popoverWidth, height: totalHeight, alignment: .top)
        .clipped()
        .animation(.spring(response: 0.30, dampingFraction: 0.86), value: hasThinking)
        .animation(nil, value: activeEffort)
        .background(
            SHPopoverLifecycleHook(
                preferredSize: CGSize(width: Self.popoverWidth, height: totalHeight),
                onWillDisappear: onWillClose,
                onDidDisappear: nil
            )
        )
    }
}

/// Pending model and thinking level while the model popover is open.
@MainActor
final class SHModelEffortDraft: ObservableObject {
    @Published var pickedModelId: String?
    @Published var effort: String?
    /// Remembers the user's most recent non-nil thinking effort during a popover session so
    /// switching past a non-thinking model and back restores their choice.
    var preferredEffort: String?
}

// MARK: - Master Orchestrator Engine & Model Menu

@MainActor
final class SHMasterEngineDraft: ObservableObject {
    @Published var harness: HarnessGroup = .claude
    /// Stem ID for the selected model within `harness`, or `""` for Harness default.
    @Published var modelStem: String = ""
    /// Selected thinking effort when `harness` encodes effort into sibling model slugs (Antigravity).
    @Published var effort: String?
    var preferredEffort: String?
}

struct SHMasterEngineMenu: View, Equatable {
    static let defaultRowId = ""

    struct GroupedModel: Equatable, Identifiable {
        let id: String
        let label: String
        let representative: HarnessModelOption
        /// Sibling effort levels encoded directly into model IDs (e.g. Antigravity `gemini-4-neon-medium`).
        let siblingEfforts: [String]
        let defaultEffort: String?
    }

    let config: MasterEnginePickerConfig
    let identifier: String
    let onSelect: (HarnessGroup, String) -> Void

    @State private var isPopoverPresented = false
    @State private var hasActiveDraftSession = false
    @State private var frozenConfig: MasterEnginePickerConfig?
    @State private var initialHarness: HarnessGroup = .claude
    @State private var initialModelId: String = ""
    @StateObject private var draft = SHMasterEngineDraft()
    @State private var isClosing = false

    nonisolated static func == (lhs: SHMasterEngineMenu, rhs: SHMasterEngineMenu) -> Bool {
        lhs.config == rhs.config && lhs.identifier == rhs.identifier
    }

    private var activeConfig: MasterEnginePickerConfig {
        hasActiveDraftSession ? (frozenConfig ?? config) : config
    }

    nonisolated static func shortHarnessLabel(_ group: HarnessGroup) -> String {
        switch group {
        case .antigravity: return "AGY"
        case .claude: return "Claude"
        case .codex: return "Codex"
        case .muse: return "Muse"
        default: return group.title
        }
    }

    /// Groups a harness's models by base stem; for harnesses that encode thinking effort into
    /// sibling model IDs (e.g. Antigravity `gemini-4-neon-low/medium/high`), collapses siblings
    /// into one row paired with an effort slider that resolves back to the exact model slug.
    nonisolated static func groupedModels(
        for harness: HarnessGroup,
        in config: MasterEnginePickerConfig,
        activeModelId: String
    ) -> [GroupedModel] {
        let rawModels = config.modelsByHarness[harness] ?? []
        let activeStem = activeModelId.isEmpty ? nil : ComposerView.baseModelStem(activeModelId)
        var order: [String] = []
        var byStem: [String: [HarnessModelOption]] = [:]
        for opt in rawModels {
            let stem = ComposerView.baseModelStem(opt.id)
            if byStem[stem] == nil { order.append(stem) }
            byStem[stem, default: []].append(opt)
        }
        return order.compactMap { stem in
            guard let group = byStem[stem], !group.isEmpty else { return nil }
            let rep = (stem == activeStem ? group.first(where: { $0.id == activeModelId }) : nil) ?? group[0]
            // Only offer effort slider when multiple sibling slugs encode effort (so the
            // slider maps directly to a concrete `settings.master.model` id).
            var siblingEfforts: [String] = []
            if group.count > 1 {
                let rawLevels = group.compactMap { opt -> String? in
                    let lower = opt.id.lowercased()
                    for level in ["low", "medium", "high", "xhigh", "max"] where lower.hasSuffix("-\(level)") {
                        return level
                    }
                    return nil
                }
                siblingEfforts = ReasoningEffortPolicy.offered(
                    rawLevels,
                    allowExtreme: config.allowExtremeReasoning,
                    keeping: embeddedEffort(from: activeModelId)
                )
            }
            let defEffort = rep.defaultReasoningLevel ?? siblingEfforts.first(where: { $0 == "medium" }) ?? siblingEfforts.last
            return GroupedModel(
                id: stem,
                label: ComposerView.cleanBaseDisplayLabel(rep.label),
                representative: rep,
                siblingEfforts: siblingEfforts,
                defaultEffort: defEffort
            )
        }
    }

    nonisolated static func embeddedEffort(from modelId: String) -> String? {
        let lower = modelId.lowercased()
        for level in ["low", "medium", "high", "xhigh", "max"] where lower.hasSuffix("-\(level)") {
            return level
        }
        return nil
    }

    nonisolated static func resolvedModelId(
        harness: HarnessGroup,
        stem: String,
        effort: String?,
        in config: MasterEnginePickerConfig
    ) -> String {
        let trimmedStem = stem.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedStem.isEmpty else { return "" }
        let rawModels = config.modelsByHarness[harness] ?? []
        if let effort, !effort.isEmpty {
            let candidate = "\(trimmedStem)-\(effort.lowercased())"
            if let match = rawModels.first(where: { $0.id.lowercased() == candidate.lowercased() }) {
                return match.id
            }
        }
        if let exact = rawModels.first(where: { $0.id.lowercased() == trimmedStem.lowercased() }) {
            return exact.id
        }
        if let byStem = rawModels.first(where: { ComposerView.baseModelStem($0.id).lowercased() == trimmedStem.lowercased() }) {
            return byStem.id
        }
        return trimmedStem
    }

    nonisolated static func pillDisplay(
        harness: HarnessGroup,
        modelId: String,
        in config: MasterEnginePickerConfig
    ) -> (title: String, effort: String?) {
        let trimmed = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return ("\(shortHarnessLabel(harness)) · Default", nil)
        }
        let rawModels = config.modelsByHarness[harness] ?? []
        if let match = rawModels.first(where: { $0.matches(trimmed) }) {
            let clean = ComposerView.cleanBaseDisplayLabel(match.label)
            let eff = embeddedEffort(from: match.id).map(SHThinkingEffortSlider.displayName(for:))
            return (clean, eff)
        }
        let eff = embeddedEffort(from: trimmed).map(SHThinkingEffortSlider.displayName(for:))
        return (ComposerView.cleanBaseDisplayLabel(trimmed), eff)
    }

    private func beginDraftSession() {
        frozenConfig = config
        initialHarness = config.activeHarness
        initialModelId = config.activeModel.trimmingCharacters(in: .whitespacesAndNewlines)
        draft.harness = config.activeHarness
        if initialModelId.isEmpty {
            draft.modelStem = Self.defaultRowId
            draft.effort = nil
        } else {
            let rawModels = config.modelsByHarness[config.activeHarness] ?? []
            if let match = rawModels.first(where: { $0.matches(initialModelId) }) {
                draft.modelStem = ComposerView.baseModelStem(match.id)
                draft.effort = Self.embeddedEffort(from: match.id)
            } else {
                draft.modelStem = ComposerView.baseModelStem(initialModelId)
                draft.effort = Self.embeddedEffort(from: initialModelId)
            }
        }
        draft.preferredEffort = draft.effort
        hasActiveDraftSession = true
    }

    private func commitDraftSession() {
        guard hasActiveDraftSession else { return }
        let snap = frozenConfig ?? config
        let nextHarness = draft.harness
        let nextModelId = Self.resolvedModelId(
            harness: nextHarness,
            stem: draft.modelStem,
            effort: draft.effort,
            in: snap
        )
        hasActiveDraftSession = false
        frozenConfig = nil
        if nextHarness != initialHarness || nextModelId != initialModelId {
            onSelect(nextHarness, nextModelId)
        }
    }

    var body: some View {
        let shownHarness = hasActiveDraftSession ? draft.harness : config.activeHarness
        let shownModelId = hasActiveDraftSession
            ? Self.resolvedModelId(harness: draft.harness, stem: draft.modelStem, effort: draft.effort, in: activeConfig)
            : config.activeModel
        let display = Self.pillDisplay(harness: shownHarness, modelId: shownModelId, in: activeConfig)

        Button {
            #if canImport(UIKit)
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            #endif
            if !isPopoverPresented {
                beginDraftSession()
                isClosing = false
                isPopoverPresented = true
            } else {
                isPopoverPresented = false
            }
        } label: {
            HStack(spacing: 6) {
                HarnessLogoView(harness: shownHarness.defaultKind, size: 14.5)
                Text(display.title)
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(SHColor.inkPrimary)
                    .lineLimit(1)
                if let eff = display.effort, !eff.isEmpty {
                    Text(eff)
                        .font(.system(size: 13.5, weight: .regular))
                        .foregroundStyle(SHColor.inkMuted)
                        .lineLimit(1)
                }
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(SHColor.inkFaint)
            }
            .padding(.horizontal, 13)
            .frame(height: ComposerView.controlSize)
        }
        .buttonStyle(SHControlPressStyle(fill: SHColor.surfaceBubble, shape: Capsule(), isOn: isPopoverPresented && !isClosing))
        .accessibilityLabel("Switch orchestrator harness and model")
        .accessibilityValue([display.title, display.effort ?? ""].filter { !$0.isEmpty }.joined(separator: " "))
        .accessibilityIdentifier(identifier)
        .popover(
            isPresented: $isPopoverPresented,
            attachmentAnchor: .rect(.rect(CGRect(x: 56, y: 0, width: 1, height: ComposerView.controlSize))),
            arrowEdge: .bottom
        ) {
            SHMasterEnginePopoverBody(
                draft: draft,
                config: activeConfig,
                onWillClose: {
                    isClosing = true
                    commitDraftSession()
                }
            )
            .presentationCompactAdaptation(.popover)
        }
        .onChange(of: isPopoverPresented) { _, presented in
            if !presented {
                commitDraftSession()
                isClosing = false
            }
        }
    }
}

struct SHMasterEnginePopoverBody: View {
    @ObservedObject var draft: SHMasterEngineDraft
    @Namespace private var modelSelectionNamespace
    let config: MasterEnginePickerConfig
    let onWillClose: () -> Void

    static let popoverWidth: CGFloat = 304

    var body: some View {
        let harnesses = config.availableHarnesses.isEmpty ? [draft.harness] : config.availableHarnesses
        let activeModelId = SHMasterEngineMenu.resolvedModelId(
            harness: draft.harness,
            stem: draft.modelStem,
            effort: draft.effort,
            in: config
        )
        let grouped = SHMasterEngineMenu.groupedModels(
            for: draft.harness,
            in: config,
            activeModelId: activeModelId
        )
        let selectedGroup = grouped.first(where: { $0.id == draft.modelStem })
        let currentLevels = selectedGroup?.siblingEfforts ?? []
        let hasThinking = !currentLevels.isEmpty
        let accentColor = SHColor.harness(draft.harness)

        let harnessSectionHeight: CGFloat = 54
        let thinkingSectionHeight: CGFloat = hasThinking ? (12 + 56) : 0
        let rowHeight: CGFloat = 44
        let totalRows = 1 + grouped.count
        let listHeight = min(CGFloat(max(1, totalRows)) * rowHeight + SHPopoverRowMetrics.bottomInset, 310)
        let totalHeight = harnessSectionHeight + thinkingSectionHeight + 6 + listHeight

        return VStack(alignment: .leading, spacing: 0) {
            // Harness selector bar
            HStack(spacing: 6) {
                ForEach(harnesses, id: \.self) { h in
                    let isSelected = draft.harness == h
                    Button {
                        #if canImport(UIKit)
                        UISelectionFeedbackGenerator().selectionChanged()
                        #endif
                        guard draft.harness != h else { return }
                        withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                            draft.harness = h
                            draft.modelStem = SHMasterEngineMenu.defaultRowId
                            draft.effort = nil
                        }
                    } label: {
                        HStack(spacing: 5) {
                            HarnessLogoView(harness: h.defaultKind, size: 13)
                            Text(SHMasterEngineMenu.shortHarnessLabel(h))
                                .font(.system(size: 12.5, weight: isSelected ? .semibold : .medium))
                                .foregroundStyle(isSelected ? SHColor.inkPrimary : SHColor.inkMuted)
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity)
                        .frame(height: 34)
                        .background(
                            Capsule(style: .continuous)
                                .fill(isSelected ? SHColor.harness(h).opacity(0.22) : SHColor.surfaceBubble.opacity(0.45))
                        )
                        .overlay(
                            Capsule(style: .continuous)
                                .strokeBorder(isSelected ? SHColor.harness(h).opacity(0.6) : SHColor.lineSubtle, lineWidth: 1)
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("master.harness.\(h.rawValue)")
                }
            }
            .padding(.horizontal, 12)
            .padding(.top, 12)
            .padding(.bottom, 8)
            .frame(height: harnessSectionHeight)

            if hasThinking {
                VStack(alignment: .leading, spacing: 0) {
                    SHThinkingEffortSlider(
                        levels: currentLevels,
                        selectedLevel: draft.effort,
                        accentColor: accentColor,
                        onSelect: { level in
                            draft.effort = level
                            draft.preferredEffort = level
                        }
                    )
                }
                .padding(.horizontal, 17)
                .padding(.top, 12)
                .transition(.opacity.combined(with: .move(edge: .top)))
            }

            Color.clear.frame(height: 6)

            ScrollViewReader { proxy in
                ScrollView {
                    VStack(spacing: 2) {
                        // Harness default row
                        modelRow(
                            id: SHMasterEngineMenu.defaultRowId,
                            label: "Harness default",
                            isChecked: draft.modelStem == SHMasterEngineMenu.defaultRowId,
                            isFirst: true,
                            isLast: grouped.isEmpty,
                            accentColor: accentColor,
                            onTap: {
                                withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                                    draft.modelStem = SHMasterEngineMenu.defaultRowId
                                    draft.effort = nil
                                }
                            }
                        )

                        ForEach(grouped) { item in
                            modelRow(
                                id: item.id,
                                label: item.label,
                                isChecked: draft.modelStem == item.id,
                                isFirst: false,
                                isLast: item.id == grouped.last?.id,
                                accentColor: accentColor,
                                onTap: {
                                    let nextEffort: String?
                                    if item.siblingEfforts.isEmpty {
                                        nextEffort = nil
                                    } else if let pref = draft.preferredEffort,
                                              let matched = item.siblingEfforts.first(where: { $0.lowercased() == pref.lowercased() }) {
                                        nextEffort = matched
                                    } else {
                                        nextEffort = item.defaultEffort ?? item.siblingEfforts.last
                                    }
                                    withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                                        draft.modelStem = item.id
                                        draft.effort = nextEffort
                                        if let nextEffort { draft.preferredEffort = nextEffort }
                                    }
                                }
                            )
                        }
                    }
                    .padding(.horizontal, SHPopoverRowMetrics.sideInset)
                    .padding(.bottom, SHPopoverRowMetrics.bottomInset)
                }
                .frame(height: listHeight)
                .onAppear {
                    proxy.scrollTo(draft.modelStem, anchor: .center)
                }
            }
        }
        .frame(width: Self.popoverWidth, height: totalHeight, alignment: .top)
        .clipped()
        .animation(.spring(response: 0.28, dampingFraction: 0.86), value: hasThinking)
        .animation(nil, value: draft.effort)
        .background(
            SHPopoverLifecycleHook(
                preferredSize: CGSize(width: Self.popoverWidth, height: totalHeight),
                onWillDisappear: onWillClose,
                onDidDisappear: nil
            )
        )
    }

    @ViewBuilder
    private func modelRow(
        id: String,
        label: String,
        isChecked: Bool,
        isFirst: Bool,
        isLast: Bool,
        accentColor: Color,
        onTap: @escaping () -> Void
    ) -> some View {
        Button {
            #if canImport(UIKit)
            UISelectionFeedbackGenerator().selectionChanged()
            #endif
            onTap()
        } label: {
            HStack(spacing: 10) {
                Text(label)
                    .font(.system(size: 14.5, weight: isChecked ? .semibold : .regular))
                    .foregroundStyle(isChecked ? SHColor.inkPrimary : SHColor.inkSecondary)
                    .lineLimit(1)
                Spacer(minLength: 8)
                if isChecked {
                    Image(systemName: "checkmark")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(accentColor)
                }
            }
            .padding(.horizontal, 12)
            .frame(height: 42)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background {
                if isChecked {
                    SHPopoverRowHighlight(isFirst: isFirst, isLast: isLast)
                        .matchedGeometryEffect(id: "master-model-selection", in: modelSelectionNamespace)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .id(id)
        .accessibilityAddTraits(isChecked ? .isSelected : [])
        .accessibilityIdentifier("master.model.\(id.isEmpty ? "default" : id)")
    }
}

// MARK: - Attachment Popover & Recent Photo Library Strip

enum SHRecentPhotosAccessState: Equatable, Sendable {
    case authorized
    case notDetermined
    case denied
}

struct SHAttachRecentPhoto: Identifiable {
    let id: String
    let isVideo: Bool
    #if canImport(UIKit)
    let image: UIImage?
    #endif

    #if canImport(UIKit)
    init(id: String, isVideo: Bool = false, image: UIImage?) {
        self.id = id
        self.isVideo = isVideo
        self.image = image
    }
    #else
    init(id: String, isVideo: Bool = false) {
        self.id = id
        self.isVideo = isVideo
    }
    #endif
}

enum SHRecentMediaPayload: Sendable {
    case photo(data: Data, filename: String)
    case video(data: Data, mimeType: String, filename: String, previewJPEG: Data?)
}

#if canImport(Photos)
private final class SHPhotoLibraryChangeBridge: NSObject, PHPhotoLibraryChangeObserver, @unchecked Sendable {
    private let onChange: @Sendable () -> Void

    init(onChange: @escaping @Sendable () -> Void) {
        self.onChange = onChange
    }

    func photoLibraryDidChange(_ changeInstance: PHChange) {
        onChange()
    }
}
#endif

/// Shared background-driven cache for the 3 most recent Photo Library photos, screenshots, and videos.
/// Never runs PhotoKit queries on the main thread so tapping `+` presents instantaneously.
@MainActor
final class SHRecentPhotosLoader: ObservableObject {
    static let shared = SHRecentPhotosLoader()
    static let maxCount = 3

    private struct FetchedAssetMeta: Sendable {
        let id: String
        let isVideo: Bool
    }

    @Published private(set) var accessState: SHRecentPhotosAccessState = .notDetermined
    @Published private(set) var items: [SHAttachRecentPhoto] = []

    private let workerQueue = DispatchQueue(label: "superharness.recentPhotos", qos: .userInitiated)
    private var isRefreshingInBackground = false
    private var needsTrailingRefresh = false
    private var hasRegisteredLibraryObserver = false
    private var activeAssetIds: Set<String> = []
    #if canImport(UIKit)
    private var thumbnailsById: [String: UIImage] = [:]
    private var degradedThumbnailIds: Set<String> = []
    #endif
    #if canImport(Photos)
    private var libraryObserver: SHPhotoLibraryChangeBridge?
    #endif

    /// Builds a clean `.jpg` attachment filename from a PhotoKit image asset's original filename.
    nonisolated static func jpegFilename(from originalFilename: String?) -> String {
        guard let raw = originalFilename?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return "recent-photo.jpg"
        }
        let stem = (raw as NSString).deletingPathExtension.trimmingCharacters(in: .whitespacesAndNewlines)
        return stem.isEmpty ? "recent-photo.jpg" : "\(stem).jpg"
    }

    /// Builds a clean video attachment filename and MIME type from a PhotoKit video asset's original filename.
    nonisolated static func videoFilenameAndMime(from originalFilename: String?) -> (filename: String, mimeType: String) {
        let raw = originalFilename?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let rawExt = (raw as NSString).pathExtension.lowercased()
        let stem = (raw as NSString).deletingPathExtension.trimmingCharacters(in: .whitespacesAndNewlines)
        let ext: String
        let mime: String
        if rawExt == "mp4" || rawExt == "m4v" {
            ext = "mp4"
            mime = "video/mp4"
        } else {
            ext = "mov"
            mime = "video/quicktime"
        }
        let cleanStem = stem.isEmpty ? "recent-video" : stem
        return ("\(cleanStem).\(ext)", mime)
    }

    #if canImport(Photos)
    private nonisolated static func mapStatus(_ status: PHAuthorizationStatus) -> SHRecentPhotosAccessState {
        switch status {
        case .authorized, .limited:
            return .authorized
        case .notDetermined:
            return .notDetermined
        case .denied, .restricted:
            return .denied
        @unknown default:
            return .denied
        }
    }
    #endif

    /// Refreshes authorization status and the top 3 recent image/video thumbnails completely off
    /// the main thread. Safe to call on app launch, foreground return, and popover open;
    /// never triggers a system permission prompt if status is `.notDetermined`.
    func refreshInBackgroundIfAuthorized() {
        #if canImport(Photos) && canImport(UIKit)
        if isRefreshingInBackground {
            needsTrailingRefresh = true
            return
        }
        isRefreshingInBackground = true
        needsTrailingRefresh = false

        let cachedReadyIds = Set(thumbnailsById.keys).subtracting(degradedThumbnailIds)
        workerQueue.async { [weak self] in
            let state = Self.mapStatus(PHPhotoLibrary.authorizationStatus(for: .readWrite))
            guard state == .authorized else {
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    self.accessState = state
                    if !self.items.isEmpty { self.items = [] }
                    self.activeAssetIds = []
                    self.finishBackgroundRefresh()
                }
                return
            }

            let fetchOptions = PHFetchOptions()
            fetchOptions.predicate = NSPredicate(
                format: "mediaType == %d OR mediaType == %d",
                PHAssetMediaType.image.rawValue,
                PHAssetMediaType.video.rawValue
            )
            fetchOptions.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
            fetchOptions.fetchLimit = Self.maxCount
            let result = PHAsset.fetchAssets(with: fetchOptions)

            var fetchedMeta: [FetchedAssetMeta] = []
            var assetsToDecode: [(String, PHAsset)] = []
            fetchedMeta.reserveCapacity(min(result.count, Self.maxCount))
            result.enumerateObjects { asset, _, stop in
                let id = asset.localIdentifier
                fetchedMeta.append(FetchedAssetMeta(id: id, isVideo: asset.mediaType == .video))
                if !cachedReadyIds.contains(id) {
                    assetsToDecode.append((id, asset))
                }
                if fetchedMeta.count >= Self.maxCount {
                    stop.pointee = true
                }
            }

            let orderedMeta = fetchedMeta
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.accessState = .authorized
                self.registerLibraryObserverIfNeeded()
                self.applyFetchedAssets(orderedMeta)
                self.finishBackgroundRefresh()
            }

            guard !assetsToDecode.isEmpty else { return }
            let imgOptions = PHImageRequestOptions()
            imgOptions.deliveryMode = .opportunistic
            imgOptions.resizeMode = .fast
            imgOptions.isNetworkAccessAllowed = true
            let targetSize = CGSize(width: 240, height: 240)
            let manager = PHImageManager.default()

            for (assetId, asset) in assetsToDecode {
                manager.requestImage(
                    for: asset,
                    targetSize: targetSize,
                    contentMode: .aspectFill,
                    options: imgOptions
                ) { [weak self] image, info in
                    guard let image else { return }
                    let isDegraded = (info?[PHImageResultIsDegradedKey] as? Bool) ?? false
                    Task { @MainActor [weak self] in
                        self?.storeDecodedThumbnail(image, for: assetId, isDegraded: isDegraded)
                    }
                }
            }
        }
        #else
        accessState = .denied
        #endif
    }

    func requestAccessAndReload() {
        #if canImport(Photos)
        Task { @MainActor [weak self] in
            let status = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
            guard let self else { return }
            let mapped = Self.mapStatus(status)
            self.accessState = mapped
            if mapped == .authorized {
                self.refreshInBackgroundIfAuthorized()
            } else {
                self.items = []
                self.activeAssetIds = []
            }
        }
        #endif
    }

    private func finishBackgroundRefresh() {
        isRefreshingInBackground = false
        if needsTrailingRefresh {
            needsTrailingRefresh = false
            refreshInBackgroundIfAuthorized()
        }
    }

    private func registerLibraryObserverIfNeeded() {
        #if canImport(Photos)
        guard !hasRegisteredLibraryObserver else { return }
        hasRegisteredLibraryObserver = true
        let bridge = SHPhotoLibraryChangeBridge { [weak self] in
            Task { @MainActor [weak self] in
                self?.refreshInBackgroundIfAuthorized()
            }
        }
        libraryObserver = bridge
        PHPhotoLibrary.shared().register(bridge)
        #endif
    }

    #if canImport(UIKit)
    private func applyFetchedAssets(_ orderedMeta: [FetchedAssetMeta]) {
        let activeSet = Set(orderedMeta.map(\.id))
        activeAssetIds = activeSet
        thumbnailsById = thumbnailsById.filter { activeSet.contains($0.key) }
        degradedThumbnailIds = degradedThumbnailIds.filter { activeSet.contains($0) }

        let nextItems = orderedMeta.map { meta in
            SHAttachRecentPhoto(id: meta.id, isVideo: meta.isVideo, image: thumbnailsById[meta.id])
        }
        let unchanged = nextItems.count == items.count
            && zip(nextItems, items).allSatisfy {
                $0.id == $1.id && $0.isVideo == $1.isVideo && $0.image === $1.image
            }
        if !unchanged {
            items = nextItems
        }
    }

    private func storeDecodedThumbnail(_ image: UIImage, for assetId: String, isDegraded: Bool) {
        guard activeAssetIds.contains(assetId) else { return }
        thumbnailsById[assetId] = image
        if isDegraded {
            degradedThumbnailIds.insert(assetId)
        } else {
            degradedThumbnailIds.remove(assetId)
        }
        if let idx = items.firstIndex(where: { $0.id == assetId }) {
            let existing = items[idx]
            items[idx] = SHAttachRecentPhoto(id: assetId, isVideo: existing.isVideo, image: image)
        }
    }
    #endif

    /// Loads either a downscaled JPEG photo or raw video bytes + preview thumbnail off the main thread.
    nonisolated func loadMediaPayload(for assetId: String) async -> SHRecentMediaPayload? {
        #if canImport(Photos) && canImport(UIKit)
        enum RawLoaded: Sendable {
            case image(data: Data, filename: String)
            case videoFile(url: URL, filename: String, mimeType: String)
        }

        let rawLoaded: RawLoaded? = await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [assetId], options: nil).firstObject else {
                    continuation.resume(returning: nil)
                    return
                }
                let resources = PHAssetResource.assetResources(for: asset)
                let once = OSAllocatedUnfairLock(initialState: false)
                let finish: @Sendable (RawLoaded?) -> Void = { value in
                    let shouldResume = once.withLock { resumed -> Bool in
                        if resumed { return false }
                        resumed = true
                        return true
                    }
                    if shouldResume {
                        continuation.resume(returning: value)
                    }
                }

                if asset.mediaType == .video {
                    guard let resource = resources.first(where: { $0.type == .fullSizeVideo })
                        ?? resources.first(where: { $0.type == .video })
                        ?? resources.first else {
                        finish(nil)
                        return
                    }
                    let (filename, mimeType) = Self.videoFilenameAndMime(from: resource.originalFilename)
                    let ext = (filename as NSString).pathExtension
                    let tmpURL = FileManager.default.temporaryDirectory
                        .appendingPathComponent("sh-recent-video-\(UUID().uuidString).\(ext.isEmpty ? "mov" : ext)")
                    try? FileManager.default.removeItem(at: tmpURL)
                    let resOptions = PHAssetResourceRequestOptions()
                    resOptions.isNetworkAccessAllowed = true
                    PHAssetResourceManager.default().writeData(for: resource, toFile: tmpURL, options: resOptions) { error in
                        if error == nil {
                            finish(.videoFile(url: tmpURL, filename: filename, mimeType: mimeType))
                        } else {
                            try? FileManager.default.removeItem(at: tmpURL)
                            finish(nil)
                        }
                    }
                } else {
                    let filename = Self.jpegFilename(from: resources.first?.originalFilename)
                    let options = PHImageRequestOptions()
                    options.deliveryMode = .highQualityFormat
                    options.version = .current
                    options.isNetworkAccessAllowed = true
                    PHImageManager.default().requestImageDataAndOrientation(for: asset, options: options) { data, _, _, _ in
                        if let data, !data.isEmpty {
                            finish(.image(data: data, filename: filename))
                        } else {
                            finish(nil)
                        }
                    }
                }
            }
        }

        guard let rawLoaded else { return nil }
        switch rawLoaded {
        case .image(let rawData, let filename):
            let jpeg = await Task.detached(priority: .userInitiated) {
                ComposerView.downscaledJPEG(from: rawData, maxDimension: 1600, quality: 0.75) ?? rawData
            }.value
            return .photo(data: jpeg, filename: filename)
        case .videoFile(let url, let filename, let mimeType):
            return await Task.detached(priority: .userInitiated) { () -> SHRecentMediaPayload? in
                defer { try? FileManager.default.removeItem(at: url) }
                guard let raw = try? Data(contentsOf: url), !raw.isEmpty else { return nil }
                let preview = await ComposerView.videoThumbnailJPEG(url: url)
                return .video(data: raw, mimeType: mimeType, filename: filename, previewJPEG: preview)
            }.value
        }
        #else
        return nil
        #endif
    }
}

/// Isolated `+` attach control using native SwiftUI `.popover` paired with Apple's native
/// `.navigationTransition(.zoom)` from the circular `+` button. On iOS 26 this morphs the
/// button directly into a chevron-free Liquid Glass popover with all four corners symmetrically
/// rounded.
private struct SHAttachMenu: View {
    private enum PendingAction {
        case photoPicker
        case fileImporter
    }

    let onTapRecentMedia: (String) -> Void
    let onChoosePhotosAndVideos: () -> Void
    let onChooseFiles: () -> Void

    @Namespace private var attachTransition
    @State private var isPresented: Bool = false
    @State private var isClosing: Bool = false
    @State private var pendingAction: PendingAction? = nil

    var body: some View {
        Button {
            #if canImport(UIKit)
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            #endif
            if !isPresented {
                isClosing = false
                isPresented = true
                // Refresh asynchronously in the background; cached thumbnails display on frame 0.
                SHRecentPhotosLoader.shared.refreshInBackgroundIfAuthorized()
            } else {
                isPresented = false
            }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 16.5, weight: .semibold))
                .foregroundStyle(SHColor.inkSecondary)
                .frame(width: ComposerView.controlSize, height: ComposerView.controlSize)
        }
        .buttonStyle(SHControlPressStyle(
            fill: SHColor.surfaceBubble,
            shape: Circle(),
            isOn: isPresented && !isClosing
        ))
        .matchedTransitionSource(id: "composer.attach", in: attachTransition) { source in
            source
                .background(.clear)
                .clipShape(RoundedRectangle(cornerRadius: ComposerView.controlSize / 2, style: .continuous))
        }
        .accessibilityLabel("Attach media or file")
        .accessibilityIdentifier("composer.attach")
        .popover(
            isPresented: $isPresented,
            attachmentAnchor: .rect(.bounds),
            arrowEdge: .bottom
        ) {
            SHAttachPopoverContainer(
                loader: SHRecentPhotosLoader.shared,
                onTapRecentMedia: { assetId in
                    isPresented = false
                    onTapRecentMedia(assetId)
                },
                onChoosePhotosAndVideos: {
                    pendingAction = .photoPicker
                    isPresented = false
                },
                onChooseFiles: {
                    pendingAction = .fileImporter
                    isPresented = false
                },
                onWillClose: {
                    isClosing = true
                },
                onDidClose: {
                    isClosing = false
                    flushPendingAction()
                }
            )
            .presentationCompactAdaptation(.popover)
            .navigationTransition(.zoom(sourceID: "composer.attach", in: attachTransition))
        }
        .onChange(of: isPresented) { _, presented in
            if !presented {
                isClosing = false
                if pendingAction != nil {
                    // Fallback in case viewDidDisappear doesn't fire (e.g. non-UIKit previews).
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(260))
                        flushPendingAction()
                    }
                }
            }
        }
    }

    private func flushPendingAction() {
        guard let action = pendingAction else { return }
        pendingAction = nil
        switch action {
        case .photoPicker:
            onChoosePhotosAndVideos()
        case .fileImporter:
            onChooseFiles()
        }
    }
}

/// Observes `SHRecentPhotosLoader` inside the presented native popover so async thumbnail decodes
/// and newly granted Photo Library access update the open popover immediately.
private struct SHAttachPopoverContainer: View {
    @ObservedObject var loader: SHRecentPhotosLoader
    let onTapRecentMedia: (String) -> Void
    let onChoosePhotosAndVideos: () -> Void
    let onChooseFiles: () -> Void
    let onWillClose: () -> Void
    let onDidClose: () -> Void

    var body: some View {
        SHAttachPopoverBody(
            recentPhotos: loader.items,
            photoAccessState: loader.accessState,
            onRequestPhotoAccess: { loader.requestAccessAndReload() },
            onTapRecentPhoto: onTapRecentMedia,
            onChoosePhotosAndVideos: onChoosePhotosAndVideos,
            onChooseFiles: onChooseFiles,
            onWillClose: onWillClose,
            onDidClose: onDidClose
        )
    }
}

/// Compact Liquid Glass attachment popover anchored above the composer `+` button.
/// Displays the 3 most recent Photo Library photos, screenshots, and videos (with a play badge)
/// on top for one-tap attachment, followed by "Photos & Videos" above "Files".
struct SHAttachPopoverBody: View {
    let recentPhotos: [SHAttachRecentPhoto]
    let photoAccessState: SHRecentPhotosAccessState
    let onRequestPhotoAccess: () -> Void
    let onTapRecentPhoto: (String) -> Void
    let onChoosePhotosAndVideos: () -> Void
    let onChooseFiles: () -> Void
    var onWillClose: () -> Void = {}
    var onDidClose: () -> Void = {}

    static let popoverWidth: CGFloat = 244
    private static let tileSize: CGFloat = 72
    private static let tileGap: CGFloat = 6
    /// Concentric with iOS 26's ~30pt Liquid Glass popover corner (`30 - 8pt side/top inset`).
    private static let topOuterRadius: CGFloat = 22
    private static let tileInnerRadius: CGFloat = 10
    private static let actionRowHeight: CGFloat = 44

    nonisolated static func preferredSize(
        accessState: SHRecentPhotosAccessState,
        recentPhotoCount: Int
    ) -> CGSize {
        let showsPhotoStrip = accessState == .authorized && recentPhotoCount > 0
        let showsAccessPrompt = accessState == .notDetermined
        let topSectionHeight: CGFloat
        if showsPhotoStrip {
            // 8pt top + 72pt tiles + 8pt bottom + 1pt divider + 5pt gap
            topSectionHeight = 8 + tileSize + 8 + 1 + 5
        } else if showsAccessPrompt {
            // 8pt top + 44pt row + 8pt bottom + 1pt divider + 5pt gap
            topSectionHeight = 8 + actionRowHeight + 8 + 1 + 5
        } else {
            topSectionHeight = SHPopoverRowMetrics.bottomInset
        }
        let height = topSectionHeight + actionRowHeight * 2 + 2 + SHPopoverRowMetrics.bottomInset
        return CGSize(width: popoverWidth, height: height)
    }

    private var showsPhotoStrip: Bool {
        photoAccessState == .authorized && !recentPhotos.isEmpty
    }

    private var showsAccessPrompt: Bool {
        photoAccessState == .notDetermined
    }

    private var hasTopSection: Bool {
        showsPhotoStrip || showsAccessPrompt
    }

    private var totalHeight: CGFloat {
        Self.preferredSize(accessState: photoAccessState, recentPhotoCount: recentPhotos.count).height
    }

    var body: some View {
        let visiblePhotos = Array(recentPhotos.prefix(SHRecentPhotosLoader.maxCount))
        VStack(alignment: .leading, spacing: 0) {
            if showsPhotoStrip {
                HStack(spacing: Self.tileGap) {
                    ForEach(Array(visiblePhotos.enumerated()), id: \.element.id) { index, photo in
                        let isTopLeading = index == 0
                        let isTopTrailing = index == SHRecentPhotosLoader.maxCount - 1
                        let shape = UnevenRoundedRectangle(
                            topLeadingRadius: isTopLeading ? Self.topOuterRadius : Self.tileInnerRadius,
                            bottomLeadingRadius: Self.tileInnerRadius,
                            bottomTrailingRadius: Self.tileInnerRadius,
                            topTrailingRadius: isTopTrailing ? Self.topOuterRadius : Self.tileInnerRadius,
                            style: .continuous
                        )
                        Button {
                            onTapRecentPhoto(photo.id)
                        } label: {
                            ZStack {
                                shape.fill(SHColor.surfaceCode)
                                #if canImport(UIKit)
                                if let uiImage = photo.image {
                                    Image(uiImage: uiImage)
                                        .resizable()
                                        .scaledToFill()
                                        .frame(width: Self.tileSize, height: Self.tileSize)
                                        .clipped()
                                } else {
                                    Image(systemName: photo.isVideo ? "video" : "photo")
                                        .font(.system(size: 16, weight: .regular))
                                        .foregroundStyle(SHColor.inkFaint)
                                }
                                #endif
                                if photo.isVideo {
                                    shape.fill(Color.black.opacity(0.14))
                                    ZStack {
                                        Circle()
                                            .fill(Color.black.opacity(0.54))
                                            .overlay(
                                                Circle()
                                                    .strokeBorder(Color.white.opacity(0.32), lineWidth: 0.75)
                                            )
                                            .shadow(color: .black.opacity(0.35), radius: 3, y: 1)
                                        Image(systemName: "play.fill")
                                            .font(.system(size: 11, weight: .semibold))
                                            .foregroundStyle(Color.white)
                                            .offset(x: 1)
                                    }
                                    .frame(width: 26, height: 26)
                                }
                            }
                            .frame(width: Self.tileSize, height: Self.tileSize)
                            .clipShape(shape)
                            .overlay(
                                shape.strokeBorder(Color.white.opacity(0.11), lineWidth: 0.75)
                            )
                            .contentShape(shape)
                        }
                        .buttonStyle(SHRecentPhotoTileButtonStyle())
                        .accessibilityLabel(photo.isVideo ? "Attach recent video \(index + 1)" : "Attach recent photo \(index + 1)")
                        .accessibilityIdentifier("composer.attach.recent.\(index)")
                    }
                    if visiblePhotos.count < SHRecentPhotosLoader.maxCount {
                        Spacer(minLength: 0)
                    }
                }
                .padding(.horizontal, SHPopoverRowMetrics.sideInset)
                .padding(.top, 8)
                .padding(.bottom, 8)

                Rectangle()
                    .fill(Color.white.opacity(0.09))
                    .frame(height: 1)
                    .padding(.horizontal, 12)
                Color.clear.frame(height: 5)
            } else if showsAccessPrompt {
                let promptShape = UnevenRoundedRectangle(
                    topLeadingRadius: Self.topOuterRadius,
                    bottomLeadingRadius: Self.tileInnerRadius,
                    bottomTrailingRadius: Self.tileInnerRadius,
                    topTrailingRadius: Self.topOuterRadius,
                    style: .continuous
                )
                Button {
                    onRequestPhotoAccess()
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "photo.stack")
                            .font(.system(size: 14.5, weight: .medium))
                            .foregroundStyle(SHColor.inkSecondary)
                            .frame(width: 22, alignment: .center)
                        Text("Recent Photos")
                            .font(.system(size: 14.5, weight: .medium))
                            .foregroundStyle(SHColor.inkPrimary)
                            .lineLimit(1)
                        Spacer(minLength: 6)
                        Text("Allow")
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(SHColor.inkMuted)
                    }
                    .padding(.horizontal, 12)
                    .frame(height: Self.actionRowHeight)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(promptShape.fill(Color.white.opacity(0.055)))
                    .overlay(promptShape.strokeBorder(Color.white.opacity(0.08), lineWidth: 0.75))
                    .contentShape(promptShape)
                }
                .buttonStyle(SHRecentPhotoTileButtonStyle())
                .accessibilityIdentifier("composer.attach.recent.allow")
                .padding(.horizontal, SHPopoverRowMetrics.sideInset)
                .padding(.top, 8)
                .padding(.bottom, 8)

                Rectangle()
                    .fill(Color.white.opacity(0.09))
                    .frame(height: 1)
                    .padding(.horizontal, 12)
                Color.clear.frame(height: 5)
            } else {
                Color.clear.frame(height: SHPopoverRowMetrics.bottomInset)
            }

            VStack(spacing: 2) {
                Button {
                    onChoosePhotosAndVideos()
                } label: {
                    actionRowLabel(title: "Photos & Videos", systemImage: "photo.on.rectangle.angled")
                }
                .buttonStyle(SHAttachPopoverRowStyle(isFirst: !hasTopSection, isLast: false))
                .accessibilityIdentifier("composer.attach.photos")

                Button {
                    onChooseFiles()
                } label: {
                    actionRowLabel(title: "Files", systemImage: "folder")
                }
                .buttonStyle(SHAttachPopoverRowStyle(isFirst: false, isLast: true))
                .accessibilityIdentifier("composer.attach.files")
            }
            .padding(.horizontal, SHPopoverRowMetrics.sideInset)
            .padding(.bottom, SHPopoverRowMetrics.bottomInset)
        }
        .frame(width: Self.popoverWidth, height: totalHeight, alignment: .top)
        .clipped()
        .animation(.spring(response: 0.30, dampingFraction: 0.86), value: photoAccessState)
        .animation(.spring(response: 0.30, dampingFraction: 0.86), value: visiblePhotos.count)
        .background(
            SHPopoverLifecycleHook(
                preferredSize: CGSize(width: Self.popoverWidth, height: totalHeight),
                onWillDisappear: onWillClose,
                onDidDisappear: onDidClose
            )
        )
    }

    private func actionRowLabel(title: String, systemImage: String) -> some View {
        HStack(spacing: 11) {
            Image(systemName: systemImage)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(SHColor.inkSecondary)
                .frame(width: 22, alignment: .center)
            Text(title)
                .font(.system(size: 15, weight: .regular))
                .foregroundStyle(SHColor.inkPrimary)
                .lineLimit(1)
            Spacer(minLength: 4)
        }
        .padding(.horizontal, 12)
        .frame(height: Self.actionRowHeight)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
}

private struct SHAttachPopoverRowStyle: ButtonStyle {
    var isFirst: Bool
    var isLast: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background {
                if configuration.isPressed {
                    SHPopoverRowHighlight(isFirst: isFirst, isLast: isLast)
                }
            }
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

private struct SHRecentPhotoTileButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.95 : 1.0)
            .opacity(configuration.isPressed ? 0.84 : 1.0)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

#if canImport(UIKit)
/// Hooks into the popover hosting controller's lifecycle and keeps its `preferredContentSize`
/// synchronized when dynamic content (like the Thinking slider or recent photos strip) appears
/// or disappears while the popover is open.
private struct SHPopoverLifecycleHook: UIViewControllerRepresentable {
    let preferredSize: CGSize
    let onWillDisappear: () -> Void
    let onDidDisappear: (() -> Void)?

    func makeUIViewController(context: Context) -> Controller {
        Controller(preferredSize: preferredSize, onWillDisappear: onWillDisappear, onDidDisappear: onDidDisappear)
    }

    func updateUIViewController(_ controller: Controller, context: Context) {
        controller.onWillDisappear = onWillDisappear
        controller.onDidDisappear = onDidDisappear
        controller.updatePreferredSize(preferredSize)
    }

    final class Controller: UIViewController {
        var preferredSize: CGSize
        var onWillDisappear: () -> Void
        var onDidDisappear: (() -> Void)?

        init(
            preferredSize: CGSize,
            onWillDisappear: @escaping () -> Void,
            onDidDisappear: (() -> Void)?
        ) {
            self.preferredSize = preferredSize
            self.onWillDisappear = onWillDisappear
            self.onDidDisappear = onDidDisappear
            super.init(nibName: nil, bundle: nil)
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        override func viewWillAppear(_ animated: Bool) {
            super.viewWillAppear(animated)
            syncParentPreferredSize()
        }

        func updatePreferredSize(_ size: CGSize) {
            preferredSize = size
            syncParentPreferredSize()
        }

        private func syncParentPreferredSize() {
            var target = parent
            while let next = target?.parent,
                  target?.popoverPresentationController == nil,
                  target?.presentingViewController == nil {
                target = next
            }
            guard let host = target, host.preferredContentSize != preferredSize else { return }
            host.preferredContentSize = preferredSize
        }

        override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            onWillDisappear()
        }

        override func viewDidDisappear(_ animated: Bool) {
            super.viewDidDisappear(animated)
            onDidDisappear?()
        }
    }
}
#else
private struct SHPopoverLifecycleHook: View {
    let preferredSize: CGSize
    let onWillDisappear: () -> Void
    let onDidDisappear: (() -> Void)?
    var body: some View { Color.clear }
}
#endif

#if canImport(UIKit)
/// Native UIKit button overlay for Send: short tap steers immediately, long press opens
/// the "Steer Now / Queue for Later" UIMenu WITHOUT resigning UITextView first responder,
/// keeping the keyboard anchored in place so the menu never desyncs.
private struct SHSendMenuButton: UIViewRepresentable {
    let isEnabled: Bool
    let onSteer: () -> Void
    let onQueue: () -> Void

    final class Coordinator: NSObject {
        var onSteer: () -> Void
        var onQueue: () -> Void

        init(onSteer: @escaping () -> Void, onQueue: @escaping () -> Void) {
            self.onSteer = onSteer
            self.onQueue = onQueue
        }

        @objc func handlePrimaryTap() {
            onSteer()
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(onSteer: onSteer, onQueue: onQueue)
    }

    func makeUIView(context: Context) -> UIButton {
        let button = UIButton(type: .system)
        button.backgroundColor = .clear
        button.showsMenuAsPrimaryAction = false
        button.addTarget(context.coordinator, action: #selector(Coordinator.handlePrimaryTap), for: .touchUpInside)
        applyState(to: button, coordinator: context.coordinator)
        return button
    }

    func updateUIView(_ uiView: UIButton, context: Context) {
        context.coordinator.onSteer = onSteer
        context.coordinator.onQueue = onQueue
        applyState(to: uiView, coordinator: context.coordinator)
    }

    private func applyState(to button: UIButton, coordinator: Coordinator) {
        button.isEnabled = isEnabled
        if isEnabled {
            let steer = UIAction(
                title: "Steer Now",
                image: UIImage(systemName: "arrow.up.circle.fill")
            ) { _ in
                coordinator.onSteer()
            }
            let queue = UIAction(
                title: "Queue for Later",
                image: UIImage(systemName: "text.badge.plus")
            ) { _ in
                coordinator.onQueue()
            }
            button.menu = UIMenu(children: [steer, queue])
        } else {
            button.menu = nil
        }
    }
}
#endif

/// The selected row's highlight in the model popover. On iOS 26 its corners are concentric with
/// the popover's glass container, so a row by an edge follows the popover's corner.
/// Insets of the model rows inside the popover. The gap is narrowest under the last row and
/// widens to the sides, so it grows steadily up the popover's bottom corners and never pinches.
enum SHPopoverRowMetrics {
    static let sideInset: CGFloat = 8
    static let bottomInset: CGFloat = 6
    /// Corners away from the popover's edge.
    static let innerRadius: CGFloat = 12
    /// The last row's bottom corners. A circle centred between the gaps (the mean inset
    /// subtracted from the popover's radius) makes the gap run from 6pt at the bottom to 8pt
    /// at the side without dipping in between.
    static var outerRadius: CGFloat { SHRadius.systemPopover - (sideInset + bottomInset) / 2 }
}

/// The selected row's highlight. Top/bottom edge rows follow the popover's concentric curve while
/// interior corners stay compact.
private struct SHPopoverRowHighlight: View {
    var isFirst: Bool = false
    var isLast: Bool

    var body: some View {
        let top = isFirst ? SHPopoverRowMetrics.outerRadius : SHPopoverRowMetrics.innerRadius
        let bottom = isLast ? SHPopoverRowMetrics.outerRadius : SHPopoverRowMetrics.innerRadius
        UnevenRoundedRectangle(
            topLeadingRadius: top,
            bottomLeadingRadius: bottom,
            bottomTrailingRadius: bottom,
            topTrailingRadius: top,
            style: .continuous
        )
        .fill(Color.white.opacity(0.07))
    }
}
