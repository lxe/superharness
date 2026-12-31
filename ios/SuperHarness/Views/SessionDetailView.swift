import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

public struct SessionDetailView: View {
    @Bindable var store: AppStore
    public let session: UnifiedSession
    @Environment(\.dismiss) private var dismiss

    @State private var isPinnedToBottom: Bool = true
    @State private var isPastLatestThreshold: Bool = false
    @State private var userIsDragging: Bool = false
    @State private var sendTrigger: Int = 0
    @State private var isLoadingEarlier: Bool = false
    @State private var isPrependingEarlier: Bool = false
    @State private var pinnedPrependAnchorId: String? = nil
    @State private var prependSettleTask: Task<Void, Never>? = nil
    @State private var prependAnchor = SHTranscriptPrependAnchorController()
    @State private var scrollGeometryBox = ScrollGeometryBox()
    @State private var scrollToBottomTrigger: Int = 0
    @State private var scrollPosition = ScrollPosition(edge: .bottom)
    @State private var anchoredSessionId: String? = nil
    @State private var suppressUnpinUntil: Date = .distantPast
    @State private var composerHeight: CGFloat = 96
    @State private var isRenameAlertPresented: Bool = false
    @State private var renameDraft: String = ""
    @State private var isNewFolderAlertPresented: Bool = false
    @State private var newFolderDraft: String = ""
    @State private var isThreadInfoExpanded: Bool = false
    @State private var isInteractivePopActive: Bool = false
    @State private var currentBottomSafeArea: CGFloat = 0
    @State private var homeIndicatorInset: CGFloat = 0
    @State private var frozenKeyboardInset: CGFloat = 0
    @State private var submittedQuestionKeys: Set<String> = []

    /// Active unanswered interactive question pinned to the bottom of the scroll area.
    struct ActivePendingQuestion: Equatable {
        let key: String
        let messageId: String
        let blockIndex: Int
        let questions: [QuestionItem]
    }

    static func extractActivePendingQuestion(
        from messages: [UnifiedMessage]
    ) -> ActivePendingQuestion? {
        for message in messages.reversed() {
            if message.role == .user {
                // User already replied (or has a pending reply) after any earlier question.
                return nil
            }
            guard message.role == .assistant else { continue }
            for (bIdx, block) in message.blocks.enumerated().reversed() {
                if case .question(let questions, let answered) = block {
                    let isAnswered = (answered == true) || questions.contains(where: {
                        let ans = $0.answer?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                        return !ans.isEmpty
                    })
                    guard !isAnswered, !questions.isEmpty else { continue }
                    let sig = questions.map(\.question).joined(separator: "|")
                    let key = "\(message.id)::\(sig)"
                    return ActivePendingQuestion(
                        key: key,
                        messageId: message.id,
                        blockIndex: bIdx,
                        questions: questions
                    )
                }
            }
        }
        return nil
    }

    static func capturedKeyboardInset(totalBottomSafeArea: CGFloat, homeIndicatorInset: CGFloat) -> CGFloat {
        max(0, totalBottomSafeArea - homeIndicatorInset)
    }

    static func interactivePopBottomPadding(isInteractivePopActive: Bool, frozenKeyboardInset: CGFloat) -> CGFloat {
        isInteractivePopActive ? max(0, frozenKeyboardInset) : 0
    }
    /// Resolves the inline activity row shown at the bottom of the transcript.
    /// Invariant: whenever the thread is busy (top-right spinner / Stop button active) or
    /// awaiting a reply after send, the bottom of the transcript always shows a live working row.
    static func resolvedActivity(
        liveActivity: LiveActivityState?,
        isBusy: Bool,
        isAwaitingReply: Bool
    ) -> LiveActivityState? {
        let working = isBusy || isAwaitingReply
        guard var activity = liveActivity else {
            return working ? LiveActivityState(isWorking: true) : nil
        }
        if working {
            if !activity.isWorking { activity.focus = nil }
            activity.isWorking = true
            return activity
        }
        let hasDetails = !(activity.steps?.isEmpty ?? true) || !(activity.runningTasks?.isEmpty ?? true)
        return activity.isWorking || hasDetails ? activity : nil
    }

    /// Adaptive block budget for the initial eager VStack render window so opening heavy
    /// multi-hundred-block coding threads stays fast while always keeping a full screen of
    /// recent history visible (at least 6 messages).
    private static let initialRenderBlockBudget: Int = 140
    private static let minRenderedMessages: Int = 6
    @State private var visibleBlockBudget: Int = SessionDetailView.initialRenderBlockBudget
    private static var usesGlassPopover: Bool {
        if #available(iOS 26.0, *) { return true }
        return false
    }

    public init(store: AppStore, session: UnifiedSession) {
        self.store = store
        self.session = session
    }

    public var body: some View {
        let currentSession = store.sessions.first(where: { $0.id == session.id }) ?? session
        let transcript = store.transcriptsBySessionId[session.id]
        let messages = store.messages(for: session.id)
        let visibleMessages = Self.tailWindow(
            messages,
            maxBlocks: visibleBlockBudget,
            minMessages: Self.minRenderedMessages
        )
        let hasBufferedEarlier = visibleMessages.count < messages.count
        let showLoadEarlier = Self.shouldShowLoadEarlier(
            loadedMessageCount: messages.count,
            visibleMessageCount: visibleMessages.count,
            totalMessageCount: transcript?.totalCount ?? messages.count,
            transcriptHasMore: transcript?.hasMore == true
        )
        let isLoadingInitialTranscript = (transcript == nil && messages.isEmpty)
        let liveActivity = transcript?.liveActivity
        let isBusy = store.isSessionBusy(session.id)
        // Always show the bottom working row whenever the session is busy (matching the top-right
        // spinner and Stop button) or immediately after sending before the host reports activity.
        let shownActivity = Self.resolvedActivity(
            liveActivity: liveActivity,
            isBusy: isBusy,
            isAwaitingReply: store.isAwaitingReply(session.id)
        )
        let isStreaming = store.streamingMessagesBySessionId[session.id] != nil
        let availableModels: [HarnessModelOption] = {
            guard !currentSession.isMaster, let group = currentSession.harness.harnessGroup else { return [] }
            return store.catalog?.models(for: group) ?? []
        }()
        let masterEngineConfig: MasterEnginePickerConfig? = {
            guard currentSession.isMaster else { return nil }
            let effective = store.effectiveMasterEngine
            let available = store.availableMasterHarnesses
            var modelsByHarness: [HarnessGroup: [HarnessModelOption]] = [:]
            for h in Set(available + [effective.harness]) {
                modelsByHarness[h] = store.catalog?.models(for: h) ?? []
            }
            return MasterEnginePickerConfig(
                activeHarness: effective.harness,
                activeModel: effective.model,
                availableHarnesses: available,
                modelsByHarness: modelsByHarness,
                allowExtremeReasoning: store.allowExtremeReasoning
            )
        }()
        let currentModelOption: HarnessModelOption? = {
            guard !availableModels.isEmpty else { return nil }
            guard let currentId = currentSession.model else {
                return availableModels.first(where: { $0.isDefault == true }) ?? availableModels.first
            }
            return availableModels.first(where: { $0.matches(currentId) })
        }()
        let availableReasoningLevels = currentSession.isMaster ? [] : ReasoningEffortPolicy.offered(
            currentModelOption?.reasoningLevels ?? [],
            allowExtreme: store.allowExtremeReasoning,
            keeping: currentSession.reasoningEffort
        )
        let harnessKind = currentSession.harness

        // Explicitly queued messages ("Queue for Later") held until the active turn ends.
        let filteredQueued = store.queuedMessages(for: session.id)
        let activeQuestion = Self.extractActivePendingQuestion(from: messages)

        ZStack(alignment: .bottom) {
            ZStack(alignment: .bottomTrailing) {
                Group {
                    if isLoadingInitialTranscript {
                        // Bottom-aligned shimmering skeleton right above the floating composer
                        VStack(spacing: 0) {
                            Spacer(minLength: 16)
                            TranscriptSkeletonView()
                                .padding(.horizontal, SHLayout.screenPad)
                                .padding(.bottom, max(composerHeight + 12, 108))
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background { SHColor.surfaceCanvas.ignoresSafeArea(.all) }
                    } else {
                    ScrollView {
                        // Use eager VStack (not LazyVStack): initial transcripts are tail-capped (15 messages),
                        // and LazyVStack + .defaultScrollAnchor(.bottom) on variable-height messages/collapsed
                        // cards can overshoot contentOffset.y past contentSize.height, leaving the viewport blank
                        // until the user drags down to clamp UIScrollView back into bounds.
                        VStack(alignment: .leading, spacing: store.chatMetrics.messageGap) {
                            Color.clear.frame(height: 8)

                            if showLoadEarlier {
                                loadEarlierButton(
                                    hasBufferedEarlier: hasBufferedEarlier,
                                    topAnchorId: visibleMessages.first?.id
                                )
                            }

                            if visibleMessages.isEmpty {
                                emptyTranscriptView(for: currentSession)
                            } else {
                                let activeAnchorId = pinnedPrependAnchorId ?? visibleMessages.first?.id
                                ForEach(visibleMessages) { message in
                                    let pendingState = store.pendingDeliveryState(for: session.id, messageId: message.id)
                                    let suppressedQIdx = activeQuestion?.messageId == message.id ? activeQuestion?.blockIndex : nil
                                    MessageBubbleView(
                                        message: message,
                                        sessionId: session.id,
                                        harness: harnessKind,
                                        pendingDeliveryState: pendingState,
                                        suppressedQuestionBlockIndex: suppressedQIdx,
                                        onAnswerQuestion: { answer in
                                            store.submitMessage(for: session.id, text: answer, attachments: [], mode: .steer)
                                            sendTrigger += 1
                                        },
                                        onTapImage: { payload in
                                            store.lightboxPayload = payload
                                        },
                                        onLoadMedia: { path in
                                            await store.loadMediaData(path: path, maxWidth: 320)
                                        },
                                        onRetryPending: {
                                            store.retryPendingMessage(for: session.id, messageId: message.id)
                                        },
                                        onDismissPending: {
                                            store.dismissPendingMessage(for: session.id, messageId: message.id)
                                        }
                                    )
                                    .equatable()
                                    .background {
                                        if message.id == activeAnchorId {
                                            SHTranscriptAnchorRowProbe(
                                                messageId: message.id,
                                                controller: prependAnchor
                                            )
                                        }
                                    }
                                    .id(message.id)
                                }
                            }

                            // Scrollable inline activity row — equalized 8pt rhythm below assistant blocks.
                            if let activity = shownActivity {
                                LiveStepsBarView(
                                    activity: activity,
                                    accentColor: SHColor.harness(currentSession.harness)
                                )
                                .padding(.top, messages.last?.role == .assistant ? -(store.chatMetrics.messageGap - store.chatMetrics.blockGap) : 0)
                            }

                            // A problem with this session (the harness failed, the transcript
                            // could not load) is shown here, in its thread.
                            if let notice = store.sessionNotices[session.id] {
                                SessionNoticeRow(notice: notice) { store.dismissSessionNotice(for: session.id) }
                            }

                            // Active interactive question pinned as the very last item in the scroll
                            // area so prose stays scrollable above and selecting/submitting is effortless.
                            if let active = activeQuestion, !submittedQuestionKeys.contains(active.key) {
                                QuestionBlockView(
                                    questions: active.questions,
                                    answered: false,
                                    onSubmit: { answer in
                                        submittedQuestionKeys.insert(active.key)
                                        store.submitMessage(for: session.id, text: answer, attachments: [], mode: .steer)
                                        sendTrigger += 1
                                    }
                                )
                                .id(active.key)
                            }

                            // Dynamic bottom clearance so last message clears the floating composer
                            // while scrolled content glides smoothly behind its rounded corners.
                            Color.clear
                                .frame(height: max(composerHeight + 10, 102))
                                .id("transcript-bottom")
                        }
                        .padding(.horizontal, SHLayout.screenPad)
                        .background {
                            SHTranscriptScrollViewProbe(controller: prependAnchor)
                        }
                        .scrollTargetLayout()
                        .transaction { $0.animation = nil }
                    }
                    .accessibilityIdentifier("transcript.scroll")
                    .scrollPosition($scrollPosition)
                    .defaultScrollAnchor(.bottom, for: .initialOffset)
                    .defaultScrollAnchor((isPinnedToBottom && !isInteractivePopActive) ? .bottom : nil, for: .sizeChanges)
                    .scrollDismissesKeyboard(.never)
                    .background { SHColor.surfaceCanvas.ignoresSafeArea(.all) }
                    .onScrollPhaseChange { _, newPhase in
                        userIsDragging = (newPhase == .interacting || newPhase == .decelerating)
                        if newPhase == .interacting && isPrependingEarlier && !isLoadingEarlier {
                            cancelPrependAnchor()
                        } else if newPhase == .idle && isLoadingEarlier && isPrependingEarlier {
                            prependAnchor.refreshBaseline()
                        }
                    }
                    .onScrollGeometryChange(for: ScrollBottomZone.self) { geo in
                        scrollGeometryBox.update(
                            contentHeight: geo.contentSize.height,
                            containerHeight: geo.containerSize.height,
                            contentOffsetY: geo.contentOffset.y,
                            topInset: geo.contentInsets.top,
                            bottomInset: geo.contentInsets.bottom
                        )
                        let m = Self.scrollBottomMetrics(
                            contentHeight: geo.contentSize.height,
                            containerHeight: geo.containerSize.height,
                            contentOffsetY: geo.contentOffset.y,
                            visibleMaxY: geo.visibleRect.maxY,
                            topInset: geo.contentInsets.top,
                            bottomInset: geo.contentInsets.bottom
                        )
                        return ScrollBottomZone(
                            isNearBottom: m.distanceFromBottom <= 80,
                            isPastLatestThreshold: m.distanceFromBottom > 180,
                            needsOvershootSnap: m.overshootPastBottom > 2
                        )
                    } action: { _, zone in
                        guard !isInteractivePopActive else { return }
                        if isPastLatestThreshold != zone.isPastLatestThreshold {
                            isPastLatestThreshold = zone.isPastLatestThreshold
                        }
                        if !userIsDragging && !isPrependingEarlier && !isLoadingEarlier && zone.needsOvershootSnap {
                            // Self-heal if contentSize ever shrinks beneath the current bottom offset
                            // (e.g. collapsed card or async text/media sizing), preventing blank void below content.
                            isPinnedToBottom = true
                            isPastLatestThreshold = false
                            snapToBottomWithoutAnimation()
                            return
                        }
                        if zone.isNearBottom && !isLoadingEarlier && !isPrependingEarlier {
                            if !isPinnedToBottom { isPinnedToBottom = true }
                        } else if zone.isPastLatestThreshold && userIsDragging && Date() >= suppressUnpinUntil {
                            if isPinnedToBottom { isPinnedToBottom = false }
                        }
                    }
                    .onScrollGeometryChange(for: CGFloat.self) { geo in
                        isPrependingEarlier ? geo.contentSize.height : 0
                    } action: { _, newHeight in
                        guard isPrependingEarlier, !userIsDragging, newHeight > 0 else { return }
                        prependAnchor.reconcileIfArmed()
                    }
                    .onAppear {
                        anchorBottomIfNeeded(sessionId: session.id, hasMessages: !messages.isEmpty)
                    }
                    .onChange(of: session.id) { _, newId in
                        cancelPrependAnchor()
                        anchoredSessionId = nil
                        isPinnedToBottom = true
                        isPastLatestThreshold = false
                        userIsDragging = false
                        visibleBlockBudget = Self.initialRenderBlockBudget
                        anchorBottomIfNeeded(sessionId: newId, hasMessages: !messages.isEmpty)
                    }
                    .onChange(of: messages.isEmpty) { _, isEmpty in
                        if !isEmpty {
                            anchorBottomIfNeeded(sessionId: session.id, hasMessages: true)
                        }
                    }
                    .onChange(of: messages.count) { oldCount, newCount in
                        guard newCount > oldCount, isPinnedToBottom, !userIsDragging, !isLoadingEarlier, !isPrependingEarlier else { return }
                        snapToBottomWithoutAnimation()
                    }
                    .onChange(of: sendTrigger) { _, _ in
                        suppressUnpinUntil = Date().addingTimeInterval(0.8)
                        userIsDragging = false
                        isPinnedToBottom = true
                        isPastLatestThreshold = false
                        snapToBottomWithoutAnimation()
                    }
                    .onChange(of: scrollToBottomTrigger) { _, _ in
                        suppressUnpinUntil = Date().addingTimeInterval(0.8)
                        userIsDragging = false
                        isPinnedToBottom = true
                        isPastLatestThreshold = false
                        withAnimation(.easeOut(duration: 0.22)) {
                            scrollPosition.scrollTo(edge: .bottom)
                        }
                    }
                    } // end else (!isLoadingInitialTranscript)
                    }
                    .task(id: session.id) {
                        isPinnedToBottom = true
                        isPastLatestThreshold = false
                        userIsDragging = false
                        if let group = currentSession.harness.harnessGroup {
                            Task { await store.refreshCatalogIfNeeded(for: group) }
                        }
                        if store.transcriptsBySessionId[session.id] == nil {
                            await store.loadTranscript(for: session.id)
                        }
                        anchorBottomIfNeeded(sessionId: session.id, hasMessages: !store.messages(for: session.id).isEmpty)
                    }

                    // Floating scroll-to-bottom button, centered above the composer. It depends on
                    // the pinned flag as well as the distance: while the transcript follows new
                    // output it stays hidden, so growing content at the bottom cannot flash it.
                    let showLatestButton = !isPinnedToBottom && isPastLatestThreshold && !messages.isEmpty
                    Group {
                        if showLatestButton {
                            Button {
                                scrollToBottomTrigger += 1
                            } label: {
                                Image(systemName: "arrow.down")
                                    .font(.system(size: 15, weight: .semibold))
                                    .foregroundStyle(SHColor.inkPrimary)
                                    .frame(width: 38, height: 38)
                                    .modifier(ScrollToBottomSurface())
                                    .contentShape(Circle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Scroll to bottom")
                            .accessibilityIdentifier("transcript.latest")
                            .padding(.bottom, max(composerHeight, 84) + 10)
                            .transition(.opacity.combined(with: .scale(scale: 0.9)))
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .center)
                    .animation(.easeInOut(duration: 0.16), value: showLatestButton)
            }

            // Grounded bottom dock: queued tray (matching Desktop SessionPane placement) + Composer,
            // anchored flush at bottom (above keyboard when open) so transcript clearance tracks both.
            VStack(spacing: SHSpacing.xs) {
                if !filteredQueued.isEmpty {
                    QueuedMessagesTrayView(
                        items: filteredQueued,
                        isAgentBusy: isBusy,
                        harnessLabel: currentSession.harnessGroup == .master
                            ? nil
                            : HarnessVisual.forKind(currentSession.harness).label,
                        canManageNative: currentSession.harnessGroup == .codex,
                        onSendNow: { id in
                            if await store.sendQueuedMessageNow(for: session.id, id: id) {
                                sendTrigger += 1
                            }
                        },
                        onEdit: { id in
                            _ = await store.editQueuedMessage(for: session.id, id: id)
                        },
                        onRemove: { id in
                            _ = await store.removeQueuedMessage(for: session.id, id: id)
                        },
                        onTapAttachment: { att in
                            store.lightboxPayload = LightboxPayload(
                                title: att.name,
                                dataUrl: att.previewDataUrl,
                                path: att.path
                            )
                        },
                        onLoadMedia: { path in
                            await store.loadMediaData(path: path, maxWidth: 160)
                        }
                    )
                }

                ComposerView(
                session: currentSession,
                text: Binding(
                    get: { store.draftInputs[session.id] ?? "" },
                    set: { store.draftInputs[session.id] = $0 }
                ),
                attachments: store.draftAttachments[session.id] ?? [],
                uploadingAttachmentIds: store.uploadingAttachmentIds,
                availableModels: availableModels,
                reasoningLevels: availableReasoningLevels,
                harnessDefaultEffort: HarnessGroup(rawValue: currentSession.harnessGroup.rawValue).flatMap { store.catalog?.defaultReasoning(for: $0) },
                allowExtremeReasoning: store.allowExtremeReasoning,
                isSending: false,
                isStreaming: isStreaming,
                isAgentBusy: isBusy,
                onPickPhotoData: { data, filename in
                    Task { await store.addAttachment(for: session.id, jpegData: data, filename: filename) }
                },
                onPickFileData: { data, mimeType, filename, previewData in
                    Task {
                        await store.addFileAttachment(
                            for: session.id,
                            data: data,
                            mimeType: mimeType,
                            filename: filename,
                            previewImageData: previewData
                        )
                    }
                },
                dictationUnavailableReason: store.dictationUnavailableReason,
                onRemoveAttachment: { attId in
                    store.removeAttachment(for: session.id, attachmentId: attId)
                },
                onTapAttachment: { att in
                    store.lightboxPayload = LightboxPayload(
                        title: att.name,
                        dataUrl: att.previewDataUrl,
                        path: att.path
                    )
                },
                onSelectModel: { modelOption in
                    let harnessDefault = HarnessGroup(rawValue: currentSession.harnessGroup.rawValue)
                        .flatMap { store.catalog?.defaultReasoning(for: $0) }
                    let resolved = ComposerView.resolveModelSelection(
                        picked: modelOption,
                        currentEffort: currentSession.reasoningEffort,
                        availableModels: availableModels,
                        allowExtreme: store.allowExtremeReasoning,
                        harnessDefault: harnessDefault,
                        preferHarnessDefault: currentSession.harness.harnessGroup != .antigravity
                    )
                    store.commitSessionModel(
                        sessionId: session.id,
                        model: resolved.modelId,
                        reasoningEffort: resolved.effort
                    )
                },
                onSelectReasoningEffort: { effort in
                    let resolved = ComposerView.resolveEffortSelection(
                        effort: effort,
                        currentModel: currentSession.model,
                        availableModels: availableModels
                    )
                    store.commitSessionModel(
                        sessionId: session.id,
                        model: resolved.modelId,
                        reasoningEffort: resolved.effort
                    )
                },
                onSelectModelAndEffort: { modelOption, draftedEffort in
                    let harnessDefault = HarnessGroup(rawValue: currentSession.harnessGroup.rawValue)
                        .flatMap { store.catalog?.defaultReasoning(for: $0) }
                    let resolved = ComposerView.resolveModelSelection(
                        picked: modelOption,
                        currentEffort: draftedEffort ?? currentSession.reasoningEffort,
                        availableModels: availableModels,
                        allowExtreme: store.allowExtremeReasoning,
                        harnessDefault: harnessDefault,
                        preferHarnessDefault: currentSession.harness.harnessGroup != .antigravity
                    )
                    store.commitSessionModel(
                        sessionId: session.id,
                        model: resolved.modelId,
                        reasoningEffort: resolved.effort
                    )
                },
                masterEngineConfig: masterEngineConfig,
                onSelectMasterEngine: currentSession.isMaster ? { harness, model in
                    Task {
                        await store.setMasterEngine(harness: harness, model: model)
                    }
                } : nil,
                onTranscribeAudio: { wavData, onProgress in
                    try await store.transcribeDictation(wavData: wavData, onProgress: onProgress)
                },
                onStartDictationStream: { contentType, onBytesUploaded in
                    store.startStreamingDictationUpload(contentType: contentType, onBytesUploaded: onBytesUploaded)
                },
                onDictationStart: {
                    await store.prewarmDictation()
                },
                onSend: { mode in
                    if store.submitMessage(for: session.id, mode: mode) != nil {
                        sendTrigger += 1
                    }
                },
                onAbort: {
                    Task { await store.abortRun(for: session.id) }
                }
            )
            }
            .padding(.horizontal, SHSpacing.md)
            .padding(.top, SHSpacing.xs)
            .padding(.bottom, SHSpacing.sm)
            .background(alignment: .bottom) {
                LinearGradient(
                    stops: [
                        .init(color: SHColor.surfaceCanvas.opacity(0.0), location: 0.0),
                        .init(color: SHColor.surfaceCanvas.opacity(0.75), location: 0.42),
                        .init(color: SHColor.surfaceCanvas, location: 1.0),
                    ],
                    startPoint: .top,
                    endPoint: .bottom
                )
                .padding(.top, -18)
                .ignoresSafeArea(.container, edges: .bottom)
                .allowsHitTesting(false)
            }
            .onGeometryChange(for: CGFloat.self) { geo in
                geo.size.height
            } action: { newHeight in
                if abs(newHeight - composerHeight) > 0.5 {
                    composerHeight = newHeight
                }
            }
        }
        .padding(.bottom, Self.interactivePopBottomPadding(
            isInteractivePopActive: isInteractivePopActive,
            frozenKeyboardInset: frozenKeyboardInset
        ))
        .ignoresSafeArea(isInteractivePopActive ? .keyboard : [], edges: .bottom)
        .background {
            ZStack {
                SHColor.surfaceCanvas.ignoresSafeArea(.all)
                // Passively tracks the live keyboard-inclusive bottom safe area without
                // running during scroll, so interactive swipe-back can freeze vertical
                // layout at the exact pre-swipe height instead of scrolling content down.
                Color.clear
                    .allowsHitTesting(false)
                    .onGeometryChange(for: CGFloat.self) { geo in
                        geo.safeAreaInsets.bottom
                    } action: { newBottom in
                        guard !isInteractivePopActive else { return }
                        if abs(newBottom - currentBottomSafeArea) > 0.5 {
                            currentBottomSafeArea = newBottom
                        }
                    }
                #if canImport(UIKit)
                SHInteractivePopObserver(
                    onHomeIndicatorInset: { inset in
                        if abs(inset - homeIndicatorInset) > 0.5 {
                            homeIndicatorInset = inset
                        }
                    },
                    onInteractivePopChanged: { active in
                        var tx = Transaction()
                        tx.disablesAnimations = true
                        withTransaction(tx) {
                            if active {
                                frozenKeyboardInset = Self.capturedKeyboardInset(
                                    totalBottomSafeArea: currentBottomSafeArea,
                                    homeIndicatorInset: homeIndicatorInset
                                )
                                isInteractivePopActive = true
                            } else {
                                isInteractivePopActive = false
                                frozenKeyboardInset = 0
                            }
                        }
                    }
                )
                .allowsHitTesting(false)
                #endif
            }
        }
        .environment(\.shChatMetrics, store.chatMetrics)
        .overlay(alignment: .top) {
            // Before iOS 26 the card drops in below the bar. On iOS 26 it is a Liquid Glass
            // popover that grows out of the title pill (see the toolbar below).
            if isThreadInfoExpanded, !Self.usesGlassPopover {
                ZStack(alignment: .top) {
                    Color.black.opacity(0.32)
                        .ignoresSafeArea()
                        .onTapGesture {
                            withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                                isThreadInfoExpanded = false
                            }
                        }

                    ThreadInfoTopSheet(
                        session: currentSession,
                        stats: transcript?.stats,
                        messageCount: transcript?.totalCount ?? messages.count,
                        isBusy: isBusy,
                        accentTint: store.gaugeTint(for: currentSession.harness),
                        onDismiss: {
                            withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                                isThreadInfoExpanded = false
                            }
                        }
                    )
                    .padding(.horizontal, 14)
                    .padding(.top, 8)
                    .transition(.move(edge: .top).combined(with: .opacity))
                }
                .zIndex(40)
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Button {
                    dismissKeyboard()
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                        isThreadInfoExpanded.toggle()
                    }
                } label: {
                    HStack(spacing: 6) {
                        HarnessLogoView(harness: currentSession.harness, size: 14)
                        Text(currentSession.displayTitle)
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(SHColor.inkPrimary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 8.5, weight: .semibold))
                            .foregroundStyle(SHColor.inkFaint)
                            .rotationEffect(.degrees(isThreadInfoExpanded ? 180 : 0))
                    }
                    .padding(.horizontal, 14)
                    .frame(height: 44)
                    .shGlassSurface(in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(currentSession.displayTitle)
                .accessibilityHint("Tap to show thread summary, duration, host, and token usage")
                .accessibilityIdentifier("thread.header.pill")
                .popover(
                    isPresented: Binding(
                        get: { isThreadInfoExpanded && Self.usesGlassPopover },
                        set: { if !$0 { isThreadInfoExpanded = false } }
                    ),
                    attachmentAnchor: .rect(.bounds),
                    arrowEdge: .top
                ) {
                    ThreadInfoTopSheet(
                        session: currentSession,
                        stats: transcript?.stats,
                        messageCount: transcript?.totalCount ?? messages.count,
                        isBusy: isBusy,
                        accentTint: store.gaugeTint(for: currentSession.harness),
                        drawsOwnSurface: false,
                        onDismiss: { isThreadInfoExpanded = false }
                    )
                    .frame(width: 350)
                    .presentationCompactAdaptation(.popover)
                }
            }

            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    sessionActionMenuItems(for: currentSession)
                } label: {
                    // While the app is still syncing with the desktop (connecting, resyncing, or
                    // loading this thread), the button shows the same turning sync arrows as the
                    // list's status button; the busy pulse and the menu glyph wait until it's done.
                    let isSyncingThread = !store.isOfflineConfirmed && (store.isSyncing
                        || store.loadingTranscriptSessionIds.contains(currentSession.id))
                    ZStack {
                        if isSyncingThread {
                            Image(systemName: "arrow.triangle.2.circlepath")
                                .font(.system(size: 15, weight: .medium))
                                .foregroundStyle(SHColor.porcelain)
                                .symbolEffect(.rotate, options: .repeat(.continuous), isActive: true)
                                .transition(.scale(scale: 0.6).combined(with: .opacity))
                        } else if isBusy {
                            SHActivityPulse(tint: store.gaugeTint(for: currentSession.harness), size: 11)
                                .frame(width: 22, height: 22)
                                .transition(.scale(scale: 0.6).combined(with: .opacity))
                        } else {
                            Image(systemName: "ellipsis")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(SHColor.inkPrimary)
                                .transition(.scale(scale: 0.6).combined(with: .opacity))
                        }
                    }
                    .frame(width: 22, height: 22)
                    .animation(.spring(response: 0.32, dampingFraction: 0.8), value: isSyncingThread)
                }
                .accessibilityLabel("Session actions")
                .accessibilityValue(
                    store.isSyncing || store.loadingTranscriptSessionIds.contains(currentSession.id)
                        ? "Syncing with desktop" : ""
                )
            }
        }
        .alert(
            "Can’t Attach File",
            isPresented: Binding(
                get: { store.attachmentNotice != nil },
                set: { if !$0 { store.attachmentNotice = nil } }
            )
        ) {
            Button("OK", role: .cancel) { store.attachmentNotice = nil }
        } message: {
            Text(store.attachmentNotice ?? "")
        }
        .alert("Rename Thread", isPresented: $isRenameAlertPresented) {
            TextField("Thread title", text: $renameDraft)
            Button("Save") {
                let nextTitle = renameDraft
                Task { await store.renameSession(currentSession, title: nextTitle) }
            }
            Button("Cancel", role: .cancel) {}
        }
        .alert("New Folder", isPresented: $isNewFolderAlertPresented) {
            TextField("Folder name", text: $newFolderDraft)
            Button("Create & Move") {
                let name = newFolderDraft
                newFolderDraft = ""
                let color = AppStore.defaultFolderColors[store.folders.count % AppStore.defaultFolderColors.count]
                Task {
                    await store.createFolderAndAssign(sessionId: currentSession.id, name: name, color: color)
                }
            }
            Button("Cancel", role: .cancel) {
                newFolderDraft = ""
            }
        }
    }

    // MARK: - Native Toolbar Action Menu

    @ViewBuilder
    private func sessionActionMenuItems(for currentSession: UnifiedSession) -> some View {
        if !currentSession.isMaster {
            if let parent = store.parentSession(for: currentSession) {
                Button {
                    store.selectSession(parent.id)
                } label: {
                    Label("Parent: \(parent.displayTitle)", systemImage: "arrow.uturn.left")
                }
                Divider()
            }
            let childThreads = store.childSessions(for: currentSession.id)
            if !childThreads.isEmpty {
                Menu {
                    ForEach(childThreads) { child in
                        Button {
                            store.selectSession(child.id)
                        } label: {
                            Label(
                                child.displayTitle,
                                systemImage: store.isSessionBusy(child.id) ? "sparkles" : "arrow.turn.down.right"
                            )
                        }
                    }
                } label: {
                    Label(
                        childThreads.count == 1 ? "1 Child Thread" : "\(childThreads.count) Child Threads",
                        systemImage: "arrow.triangle.branch"
                    )
                }
                Divider()
            }
            Button {
                renameDraft = currentSession.displayTitle
                isRenameAlertPresented = true
            } label: {
                Label("Rename", systemImage: "pencil")
            }
            if currentSession.canFork == true {
                Button {
                    Task { await store.forkSession(currentSession) }
                } label: {
                    Label("Fork", systemImage: "arrow.triangle.branch")
                }
            }
            Menu {
                let current = currentSession.nativeSection ?? "Ungrouped"
                ForEach(store.availableSections(for: currentSession.harnessGroup), id: \.label) { section in
                    Button {
                        Task {
                            await store.moveToSection(
                                currentSession,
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
                Label("Move to Section", image: currentSession.harnessGroup.glyphImageName)
            }
            Menu {
                ForEach(store.folders.sorted(by: { $0.order < $1.order })) { folder in
                    Button {
                        Task { await store.assignFolder(sessionId: currentSession.id, folderId: folder.id) }
                    } label: {
                        if currentSession.folderId == folder.id {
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
                    newFolderDraft = ""
                    isNewFolderAlertPresented = true
                } label: {
                    Label("New Folder…", systemImage: "folder.badge.plus")
                }
                if currentSession.folderId != nil {
                    Button(role: .destructive) {
                        Task { await store.assignFolder(sessionId: currentSession.id, folderId: nil) }
                    } label: {
                        Label("Remove from Folder", systemImage: "folder.badge.minus")
                    }
                }
            } label: {
                Label("Move to Folder", image: superharnessGlyphImageName)
            }
            Button {
                Task { await store.togglePin(currentSession) }
            } label: {
                Label(currentSession.pinned ? "Unpin" : "Pin", systemImage: currentSession.pinned ? "pin.slash" : "pin")
            }
            Button {
                Task { await store.togglePinToTop(currentSession) }
            } label: {
                Label(currentSession.pinnedToTop ? "Unpin from Top" : "Pin to Top", systemImage: "arrow.up.to.line")
            }
            Divider()
        }
        Button {
            Task { await store.loadTranscript(for: session.id) }
        } label: {
            Label("Refresh Transcript", systemImage: "arrow.clockwise")
        }
        if let group = currentSession.harness.harnessGroup {
            Button {
                store.openUsageSheet(for: group)
            } label: {
                Label("\(group.title) Usage", systemImage: "chart.bar.xaxis")
            }
        }
        if !currentSession.isMaster {
            Divider()
            Button {
                Task {
                    await store.toggleHideSession(currentSession)
                    dismiss()
                }
            } label: {
                Label(currentSession.hidden ? "Unhide Session" : "Hide Session", systemImage: currentSession.hidden ? "eye" : "eye.slash")
            }
            Button(role: .destructive) {
                Task {
                    await store.archiveSession(currentSession)
                    dismiss()
                }
            } label: {
                Label("Archive Session", systemImage: "archivebox")
            }
        }
    }

    // MARK: - Bottom Anchor Helpers

    struct ScrollBottomMetrics: Equatable, Sendable {
        let distanceFromBottom: CGFloat
        let overshootPastBottom: CGFloat
    }

    /// Coarse boolean zones emitted by `onScrollGeometryChange` so scrolling does not mutate
    /// `@State` on every pixel (only when crossing the 80pt/180pt thresholds).
    private struct ScrollBottomZone: Equatable, Sendable {
        let isNearBottom: Bool
        let isPastLatestThreshold: Bool
        let needsOvershootSnap: Bool
    }

    /// Reference box updated inside `onScrollGeometryChange` without triggering SwiftUI view diffs.
    private final class ScrollGeometryBox {
        var contentHeight: CGFloat = 0
        var containerHeight: CGFloat = 0
        var contentOffsetY: CGFloat = 0
        var topInset: CGFloat = 0
        var bottomInset: CGFloat = 0

        func update(
            contentHeight: CGFloat,
            containerHeight: CGFloat,
            contentOffsetY: CGFloat,
            topInset: CGFloat,
            bottomInset: CGFloat
        ) {
            self.contentHeight = contentHeight
            self.containerHeight = containerHeight
            self.contentOffsetY = contentOffsetY
            self.topInset = topInset
            self.bottomInset = bottomInset
        }
    }

    /// Computes the exact new `contentOffset.y` that keeps every existing message below a
    /// top-prepended batch at its exact screen position, clamped to valid scroll bounds.
    nonisolated static func preservedOffsetYAfterPrepend(
        beforeOffsetY: CGFloat,
        beforeContentHeight: CGFloat,
        afterContentHeight: CGFloat,
        containerHeight: CGFloat,
        topInset: CGFloat,
        bottomInset: CGFloat
    ) -> CGFloat {
        let delta = afterContentHeight - beforeContentHeight
        let minOffsetY = -topInset
        let maxOffsetY = max(minOffsetY, afterContentHeight + bottomInset - containerHeight)
        return min(maxOffsetY, max(minOffsetY, beforeOffsetY + delta))
    }

    private func beginPrependAnchor(anchorId: String?) {
        prependSettleTask?.cancel()
        prependSettleTask = nil
        isPinnedToBottom = false
        pinnedPrependAnchorId = anchorId
        isPrependingEarlier = true
        prependAnchor.arm(anchorId: anchorId)
    }

    private func scheduleEndPrependAnchor() {
        prependSettleTask?.cancel()
        prependSettleTask = Task { @MainActor in
            // Keep the anchor armed briefly after messages arrive so any async images decoding
            // inside the newly prepended messages above the viewport stay compensated too;
            // user drag immediately disarms via `onScrollPhaseChange`.
            try? await Task.sleep(for: .milliseconds(900))
            guard !Task.isCancelled else { return }
            prependAnchor.reconcileIfArmed()
            prependAnchor.disarm()
            isPrependingEarlier = false
            pinnedPrependAnchorId = nil
            prependSettleTask = nil
        }
    }

    private func cancelPrependAnchor() {
        prependSettleTask?.cancel()
        prependSettleTask = nil
        prependAnchor.disarm()
        isPrependingEarlier = false
        pinnedPrependAnchorId = nil
    }

    /// Computes both how far the viewport is above the bottom of the transcript and whether
    /// `contentOffsetY` has overshot past the maximum valid scroll offset (leaving blank space
    /// below the last message).
    nonisolated static func scrollBottomMetrics(
        contentHeight: CGFloat,
        containerHeight: CGFloat,
        contentOffsetY: CGFloat,
        visibleMaxY: CGFloat,
        topInset: CGFloat,
        bottomInset: CGFloat
    ) -> ScrollBottomMetrics {
        let distance = max(0, contentHeight - visibleMaxY)
        guard containerHeight > 0, contentHeight > 0 else {
            return ScrollBottomMetrics(distanceFromBottom: distance, overshootPastBottom: 0)
        }
        let maxOffsetY = max(-topInset, contentHeight + bottomInset - containerHeight)
        let overshoot = max(0, contentOffsetY - maxOffsetY)
        return ScrollBottomMetrics(distanceFromBottom: distance, overshootPastBottom: overshoot)
    }

    private func anchorBottomIfNeeded(sessionId: String, hasMessages: Bool) {
        guard hasMessages, anchoredSessionId != sessionId else { return }
        anchoredSessionId = sessionId
        suppressUnpinUntil = Date().addingTimeInterval(0.6)
        isPinnedToBottom = true
        isPastLatestThreshold = false
        snapToBottomWithoutAnimation()
        Task { @MainActor in
            await Task.yield()
            guard isPinnedToBottom, !userIsDragging else { return }
            snapToBottomWithoutAnimation()
        }
    }

    private func snapToBottomWithoutAnimation() {
        var tx = Transaction()
        tx.disablesAnimations = true
        withTransaction(tx) {
            scrollPosition.scrollTo(edge: .bottom)
        }
    }

    private func dismissKeyboard() {
        #if canImport(UIKit)
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        #endif
    }

    /// Keeps the newest messages fitting within `maxBlocks` (always at least `minMessages`),
    /// avoiding eager layout of huge historical turns scrolled far above the viewport on open.
    private static func tailWindow(
        _ messages: [UnifiedMessage],
        maxBlocks: Int,
        minMessages: Int
    ) -> [UnifiedMessage] {
        guard maxBlocks < Int.max, messages.count > minMessages else { return messages }
        var blockSum = 0
        var keepCount = 0
        for msg in messages.reversed() {
            let cost = max(1, msg.blocks.count)
            if keepCount >= minMessages && blockSum + cost > maxBlocks {
                break
            }
            blockSum += cost
            keepCount += 1
        }
        if keepCount >= messages.count { return messages }
        return Array(messages.suffix(keepCount))
    }

    /// The history affordance only makes sense when at least one message is loaded and older
    /// messages exist beyond the loaded tail. `hasMore` alone is not enough: some harnesses
    /// report it while `totalCount` shows the loaded tail already contains the whole thread.
    nonisolated static func shouldShowLoadEarlier(
        loadedMessageCount: Int,
        visibleMessageCount: Int,
        totalMessageCount: Int,
        transcriptHasMore: Bool
    ) -> Bool {
        guard loadedMessageCount > 0 else { return false }
        if visibleMessageCount < loadedMessageCount { return true }
        return transcriptHasMore && totalMessageCount > loadedMessageCount
    }

    private func loadEarlierButton(hasBufferedEarlier: Bool, topAnchorId: String?) -> some View {
        HStack {
            Spacer()
            Button {
                guard !isLoadingEarlier else { return }
                // Arm synchronous UIKit UIScrollView prepend anchoring to the exact top existing
                // message so earlier messages insert silently above without moving anything below.
                beginPrependAnchor(anchorId: topAnchorId)
                if hasBufferedEarlier {
                    visibleBlockBudget = visibleBlockBudget >= 500 ? Int.max : visibleBlockBudget + 250
                    scheduleEndPrependAnchor()
                    return
                }
                Task {
                    isLoadingEarlier = true
                    defer {
                        isLoadingEarlier = false
                        scheduleEndPrependAnchor()
                    }
                    visibleBlockBudget = Int.max
                    await store.loadEarlierMessages(for: session.id)
                }
            } label: {
                HStack(spacing: 6) {
                    ZStack {
                        if isLoadingEarlier {
                            SHActivityPulse(tint: SHColor.inkSecondary, size: 13)
                        } else {
                            Image(systemName: "arrow.up.circle")
                                .font(.system(size: 12))
                        }
                    }
                    .frame(width: 14, height: 14)
                    Text(isLoadingEarlier ? "Loading earlier…" : "Load earlier messages")
                        .font(SHTypography.micro.weight(.medium))
                }
                .foregroundStyle(SHColor.inkSecondary)
                .padding(.horizontal, 12)
                .frame(height: 28)
                .background(SHColor.surfaceSubtle, in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(isLoadingEarlier)
            .accessibilityIdentifier("transcript.loadEarlier")
            Spacer()
        }
    }

    private func emptyTranscriptView(for currentSession: UnifiedSession) -> some View {
        VStack(spacing: SHSpacing.md) {
            HarnessLogoView(harness: currentSession.harness, size: 30)
            Text("Ready to collaborate")
                .font(SHTypography.heading)
                .foregroundStyle(SHColor.inkPrimary)
            Text("Send a message, voice note, or attach media below.")
                .font(SHTypography.caption)
                .foregroundStyle(SHColor.inkMuted)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 56)
    }
}

// MARK: - Single Message Renderer with Trace & Thumbnail Coalescing

private struct MessageBubbleView: View, Equatable {
    @Environment(\.shChatMetrics) private var metrics
    let message: UnifiedMessage
    let sessionId: String
    let harness: HarnessKind
    let pendingDeliveryState: PendingOutgoingMessage.DeliveryState?
    var suppressedQuestionBlockIndex: Int? = nil
    let onAnswerQuestion: (String) -> Void
    let onTapImage: (LightboxPayload) -> Void
    let onLoadMedia: ((String) async -> Data?)?
    let onRetryPending: (() -> Void)?
    var onDismissPending: (() -> Void)? = nil

    nonisolated static func == (lhs: MessageBubbleView, rhs: MessageBubbleView) -> Bool {
        lhs.message == rhs.message
            && lhs.sessionId == rhs.sessionId
            && lhs.harness == rhs.harness
            && lhs.pendingDeliveryState == rhs.pendingDeliveryState
            && lhs.suppressedQuestionBlockIndex == rhs.suppressedQuestionBlockIndex
    }

    var body: some View {
        Group {
            switch message.role {
            case .user:
                if pendingDeliveryState == nil, let injected = InjectedMessageInfo.classify(message) {
                    InjectedMessageView(info: injected)
                } else {
                    userMessageView
                }
            case .system where message.id.hasPrefix("sh-fork-"):
                ForkDividerView(message: message)
            case .assistant, .system:
                assistantMessageView
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("message.\(message.id)")
        .onAppear {
            if message.id.hasPrefix("pending-") {
                PerfLogger.markPendingBubbleRendered(sessionId: sessionId, messageId: message.id)
            }
        }
    }

    private var userMessageView: some View {
        // Photos and videos the user attached show as one thumbnail strip above the bubble.
        let imageItems: [SHAttachmentThumbItem] = message.blocks.enumerated().compactMap { idx, block in
            switch block {
            case .image(let path, let name, let dataUrl):
                let title = name ?? ((path as NSString).lastPathComponent.isEmpty ? "Image" : (path as NSString).lastPathComponent)
                return SHAttachmentThumbItem(
                    id: "\(message.id)-img-\(idx)",
                    name: title,
                    path: path,
                    mimeType: "image/jpeg",
                    dataUrl: dataUrl
                )
            case .video(let path, let name, let mimeType) where !path.isEmpty:
                let title = name ?? ((path as NSString).lastPathComponent.isEmpty ? "Video" : (path as NSString).lastPathComponent)
                return SHAttachmentThumbItem(
                    id: "\(message.id)-vid-\(idx)",
                    name: title,
                    path: path,
                    mimeType: (mimeType?.isEmpty == false) ? mimeType! : "video/mp4"
                )
            default:
                return nil
            }
        }
        let nonImageBlocks = message.blocks.filter {
            switch $0 {
            case .image: return false
            case .video(let path, _, _): return path.isEmpty
            default: return true
            }
        }

        return HStack {
            Spacer(minLength: 42)
            VStack(alignment: .trailing, spacing: 6) {
                if !imageItems.isEmpty {
                    HStack(spacing: 8) {
                        Spacer(minLength: 0)
                        SHAttachmentThumbStrip(
                            items: imageItems,
                            thumbSize: SHLayout.thumbSize,
                            onTap: { item in
                                onTapImage(LightboxPayload(title: item.name, dataUrl: item.dataUrl, path: item.path))
                            },
                            onLoadMedia: onLoadMedia
                        )
                        .fixedSize(horizontal: imageItems.count <= 3, vertical: false)
                    }
                }

                if !nonImageBlocks.isEmpty {
                    ExpandableUserBubbleContent(
                        blocks: nonImageBlocks,
                        onAnswerQuestion: onAnswerQuestion,
                        onTapImage: onTapImage,
                        onLoadMedia: onLoadMedia
                    )
                }

                if case .failed(let reason) = pendingDeliveryState {
                    HStack(spacing: 4) {
                        Image(systemName: "exclamationmark.circle.fill")
                            .font(.system(size: 10.5))
                        Text("Not delivered ·")
                        Button("Retry") { onRetryPending?() }
                            .buttonStyle(.plain)
                            .padding(.vertical, 6)
                            .contentShape(Rectangle())
                            .accessibilityIdentifier("message.retry")
                        Text("·")
                        Button("Dismiss") { onDismissPending?() }
                            .buttonStyle(.plain)
                            .padding(.vertical, 6)
                            .contentShape(Rectangle())
                            .accessibilityIdentifier("message.dismiss")
                    }
                    .font(SHTypography.micro.weight(.medium))
                    .foregroundStyle(SHColor.statusDanger)
                    .padding(.trailing, 4)

                    // Why it was not delivered, in the host's or harness's own words.
                    if !reason.isEmpty, reason != "Message not delivered" {
                        Text(SHErrorPresentation.friendlyMessage(for: reason))
                            .font(SHTypography.micro)
                            .foregroundStyle(SHColor.statusDanger.opacity(0.85))
                            .multilineTextAlignment(.trailing)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.trailing, 4)
                            .accessibilityIdentifier("message.failureReason")
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var assistantMessageView: some View {
        let renderedBlocks: [UnifiedBlock] = {
            guard let suppressedIdx = suppressedQuestionBlockIndex else { return message.blocks }
            return message.blocks.enumerated().compactMap { idx, block in
                idx == suppressedIdx ? nil : block
            }
        }()
        if renderedBlocks.isEmpty {
            EmptyView()
        } else {
            let segments = CoalescedSegment.coalesce(renderedBlocks)
            let timestampLabel: String? = message.timestamp > 0 ? UsageMetrics.formatUpdatedAgo(message.timestamp) : nil
            let lastTraceIndex: Int? = segments.indices.last { idx in
                if case .traceGroup = segments[idx] { return true }
                return false
            }
            let copyableText: String = message.role == .assistant
                ? SHMessageCopySupport.turnOutputText(from: renderedBlocks)
                : ""
            VStack(alignment: .leading, spacing: metrics.blockGap) {
                assistantSegmentsContent(segments: segments, timestampLabel: timestampLabel, lastTraceIndex: lastTraceIndex)
                if message.streaming != true && !copyableText.isEmpty {
                    HStack(spacing: 0) {
                        Spacer(minLength: 0)
                        SHCopyTurnButton(text: copyableText)
                    }
                    .padding(.top, -max(0, metrics.blockGap - 2))
                }
            }
        }
    }

    @ViewBuilder
    private func assistantSegmentsContent(
        segments: [CoalescedSegment],
        timestampLabel: String?,
        lastTraceIndex: Int?
    ) -> some View {
        ForEach(Array(segments.enumerated()), id: \.offset) { idx, segment in
                switch segment {
                case .single(let block):
                    UnifiedBlockView(
                        block: block,
                        isUserBubble: false,
                        onAnswerQuestion: onAnswerQuestion,
                        onTapImage: onTapImage,
                        onLoadMedia: onLoadMedia
                    )
                    .equatable()

                case .traceGroup(let traceBlocks):
                    CollapsedTraceGroupView(
                        blocks: traceBlocks,
                        trailingMeta: idx == lastTraceIndex ? timestampLabel : nil,
                        onAnswerQuestion: onAnswerQuestion,
                        onTapImage: onTapImage,
                        onLoadMedia: onLoadMedia
                    )
                    .equatable()

                case .imageGroup(let imgBlocks):
                    let items: [SHAttachmentThumbItem] = imgBlocks.enumerated().compactMap { idx, block in
                        guard case .image(let path, let name, let dataUrl) = block else { return nil }
                        let title = name ?? ((path as NSString).lastPathComponent.isEmpty ? "Image" : (path as NSString).lastPathComponent)
                        return SHAttachmentThumbItem(
                            id: "\(message.id)-aimg-\(idx)",
                            name: title,
                            path: path,
                            mimeType: "image/jpeg",
                            dataUrl: dataUrl
                        )
                    }
                    SHAttachmentThumbStrip(
                        items: items,
                        thumbSize: SHLayout.thumbSize,
                        onTap: { item in
                            onTapImage(LightboxPayload(title: item.name, dataUrl: item.dataUrl, path: item.path))
                        },
                        onLoadMedia: onLoadMedia
                    )
                }
            }
        }
    }

enum SHMessageCopySupport {
    /// Extracts the complete user-facing prose output from an assistant turn for
    /// one-tap clipboard copy (excluding internal thinking/tool traces).
    nonisolated static func turnOutputText(from blocks: [UnifiedBlock]) -> String {
        var parts: [String] = []
        for block in blocks {
            if case .text(let raw) = block {
                let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    parts.append(trimmed)
                }
            }
        }
        return parts.joined(separator: "\n\n")
    }
}

private struct SHCopyTurnButton: View {
    let text: String
    @State private var copied = false
    @State private var resetTask: Task<Void, Never>? = nil

    var body: some View {
        Button {
            #if canImport(UIKit)
            UIPasteboard.general.string = text
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            #endif
            copied = true
            resetTask?.cancel()
            resetTask = Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(1600))
                if !Task.isCancelled {
                    copied = false
                }
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .font(.system(size: 12, weight: copied ? .semibold : .regular))
                if copied {
                    Text("Copied")
                        .font(SHTypography.micro.weight(.medium))
                }
            }
            .foregroundStyle(copied ? SHColor.statusSuccess : SHColor.inkFaint)
            .padding(.horizontal, 6)
            .padding(.vertical, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.trailing, -6)
        .accessibilityLabel(copied ? "Copied turn output" : "Copy turn output")
        .accessibilityIdentifier("message.copyTurn")
        .onDisappear {
            resetTask?.cancel()
            resetTask = nil
        }
    }
}

/// A problem with one session, shown inside its thread: what went wrong in a sentence, the raw
/// error behind a chevron, and Dismiss. It uses the look of the failed-send line.
struct SessionNoticeRow: View {
    let notice: AppStore.SessionNotice
    let onDismiss: () -> Void
    @State private var showsDetail = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.system(size: 12))
                Text(notice.message)
                    .font(SHTypography.caption.weight(.medium))
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                if notice.detail != notice.message {
                    Button {
                        withAnimation(.easeOut(duration: 0.15)) { showsDetail.toggle() }
                    } label: {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 10, weight: .semibold))
                            .rotationEffect(.degrees(showsDetail ? 90 : 0))
                            .frame(width: 28, height: 24)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(showsDetail ? "Hide details" : "Show details")
                }
                Button("Dismiss", action: onDismiss)
                    .buttonStyle(.plain)
                    .font(SHTypography.micro.weight(.medium))
                    .accessibilityIdentifier("session.notice.dismiss")
            }
            if showsDetail {
                Text(notice.detail)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(SHColor.inkSecondary)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .foregroundStyle(SHColor.statusDanger)
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(SHColor.statusDanger.opacity(0.09), in: RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("session.notice")
    }
}

#if canImport(UIKit)
/// Passively observes UINavigationController's interactive pop gestures (both edge-swipe and
/// iOS 26 full-width content-swipe) so `SessionDetailView` can freeze its vertical keyboard
/// safe-area layout while sliding away instead of tumbling/scrolling messages downward.
private struct SHInteractivePopObserver: UIViewRepresentable {
    let onHomeIndicatorInset: @MainActor (CGFloat) -> Void
    let onInteractivePopChanged: @MainActor (Bool) -> Void

    func makeUIView(context: Context) -> SHInteractivePopObserverView {
        SHInteractivePopObserverView(
            onHomeIndicatorInset: onHomeIndicatorInset,
            onInteractivePopChanged: onInteractivePopChanged
        )
    }

    func updateUIView(_ uiView: SHInteractivePopObserverView, context: Context) {
        uiView.onHomeIndicatorInset = onHomeIndicatorInset
        uiView.onInteractivePopChanged = onInteractivePopChanged
        uiView.attachIfNeeded()
    }

    static func dismantleUIView(_ uiView: SHInteractivePopObserverView, coordinator: ()) {
        uiView.detach()
    }
}

@MainActor
private final class SHInteractivePopObserverView: UIView {
    var onHomeIndicatorInset: @MainActor (CGFloat) -> Void
    var onInteractivePopChanged: @MainActor (Bool) -> Void

    private weak var observedNavController: UINavigationController?
    private weak var edgeGesture: UIGestureRecognizer?
    private weak var contentGesture: UIGestureRecognizer?
    private var isPopActive: Bool = false
    private var hasCoordinatorCompletion: Bool = false

    init(
        onHomeIndicatorInset: @escaping @MainActor (CGFloat) -> Void,
        onInteractivePopChanged: @escaping @MainActor (Bool) -> Void
    ) {
        self.onHomeIndicatorInset = onHomeIndicatorInset
        self.onInteractivePopChanged = onInteractivePopChanged
        super.init(frame: .zero)
        isUserInteractionEnabled = false
        backgroundColor = .clear
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil {
            reportHomeIndicatorInset()
            attachIfNeeded()
        } else {
            detach()
        }
    }

    override func safeAreaInsetsDidChange() {
        super.safeAreaInsetsDidChange()
        reportHomeIndicatorInset()
    }

    private func reportHomeIndicatorInset() {
        guard let window else { return }
        onHomeIndicatorInset(window.safeAreaInsets.bottom)
    }

    func attachIfNeeded() {
        guard let nav = findNavigationController() else { return }
        if observedNavController === nav { return }
        detach()
        observedNavController = nav
        if let edge = nav.interactivePopGestureRecognizer {
            edge.addTarget(self, action: #selector(handlePopGesture(_:)))
            edgeGesture = edge
        }
        if #available(iOS 26.0, *) {
            if let content = nav.interactiveContentPopGestureRecognizer {
                content.addTarget(self, action: #selector(handlePopGesture(_:)))
                contentGesture = content
            }
        }
    }

    func detach() {
        edgeGesture?.removeTarget(self, action: #selector(handlePopGesture(_:)))
        contentGesture?.removeTarget(self, action: #selector(handlePopGesture(_:)))
        edgeGesture = nil
        contentGesture = nil
        observedNavController = nil
        isPopActive = false
        hasCoordinatorCompletion = false
    }

    private func findNavigationController() -> UINavigationController? {
        var current: UIResponder? = self
        while let next = current?.next {
            if let nav = next as? UINavigationController { return nav }
            if let vc = next as? UIViewController, let nav = vc.navigationController { return nav }
            current = next
        }
        return nil
    }

    private func attachCoordinatorCompletionIfNeeded() {
        guard isPopActive, !hasCoordinatorCompletion,
              let coordinator = observedNavController?.transitionCoordinator else { return }
        hasCoordinatorCompletion = true
        coordinator.animate(alongsideTransition: nil) { [weak self] context in
            // Read `context.isCancelled` synchronously before this completion returns: UIKit's
            // `_UIViewControllerTransitionCoordinator` holds an unsafe internal transition context
            // pointer that is freed as soon as this closure exits. Capturing `context` into an
            // async `Task` causes EXC_BAD_ACCESS in `-[_UIViewControllerTransitionCoordinator isCancelled]`.
            let wasCancelled = context.isCancelled
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.hasCoordinatorCompletion = false
                if wasCancelled {
                    self.isPopActive = false
                    self.onInteractivePopChanged(false)
                }
            }
        }
    }

    @objc private func handlePopGesture(_ recognizer: UIGestureRecognizer) {
        switch recognizer.state {
        case .began:
            if !isPopActive {
                isPopActive = true
                hasCoordinatorCompletion = false
                onInteractivePopChanged(true)
            }
            attachCoordinatorCompletionIfNeeded()
        case .changed:
            attachCoordinatorCompletionIfNeeded()
        case .ended, .cancelled, .failed:
            attachCoordinatorCompletionIfNeeded()
            if isPopActive, !hasCoordinatorCompletion {
                isPopActive = false
                onInteractivePopChanged(false)
            }
        default:
            break
        }
    }
}
#endif

/// Renders a user/steering bubble cleanly, collapsing very long messages to 6 lines with
/// a crisp "Show more" / "Show less" toggle so massive prompts don't hijack the screen.
private struct ExpandableUserBubbleContent: View {
    @Environment(\.shChatMetrics) private var metrics
    let blocks: [UnifiedBlock]
    let onAnswerQuestion: (String) -> Void
    let onTapImage: (LightboxPayload) -> Void
    let onLoadMedia: ((String) async -> Data?)?

    @State private var isExpanded: Bool = false

    private static let collapseCharThreshold = 320
    private static let collapseLineThreshold = 6
    private static let collapsedPreviewLines = 6

    private var combinedPlainText: String {
        blocks.compactMap { block in
            if case .text(let t) = block { return t }
            return nil
        }.joined(separator: "\n")
    }

    private var isCollapsible: Bool {
        let trimmed = combinedPlainText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if trimmed.count > Self.collapseCharThreshold { return true }
        let lineCount = trimmed.components(separatedBy: .newlines).count
        return lineCount > Self.collapseLineThreshold
    }

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            if isCollapsible && !isExpanded {
                Text(combinedPlainText.trimmingCharacters(in: .whitespacesAndNewlines))
                    // Same font and spacing as the expanded message, so collapsing never resizes the text.
                    .font(metrics.body)
                    .foregroundStyle(SHColor.inkPrimary)
                    .lineSpacing(metrics.lineSpacing)
                    .lineLimit(Self.collapsedPreviewLines)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                    .onTapGesture {
                        withAnimation(.easeInOut(duration: 0.18)) {
                            isExpanded = true
                        }
                    }

                Button {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        isExpanded = true
                    }
                } label: {
                    HStack(spacing: 4) {
                        Text("Show more")
                            .font(SHTypography.micro.weight(.semibold))
                        Image(systemName: "chevron.down")
                            .font(.system(size: 9, weight: .semibold))
                    }
                    .foregroundStyle(SHColor.inkSecondary)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("message.expand")
            } else {
                VStack(alignment: .trailing, spacing: metrics.blockGap) {
                    ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                        UnifiedBlockView(
                            block: block,
                            isUserBubble: true,
                            onAnswerQuestion: onAnswerQuestion,
                            onTapImage: onTapImage,
                            onLoadMedia: onLoadMedia
                        )
                        .equatable()
                    }
                }

                if isCollapsible {
                    Button {
                        withAnimation(.easeInOut(duration: 0.18)) {
                            isExpanded = false
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Text("Show less")
                                .font(SHTypography.micro.weight(.semibold))
                            Image(systemName: "chevron.up")
                                .font(.system(size: 9, weight: .semibold))
                        }
                        .foregroundStyle(SHColor.inkMuted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("message.collapse")
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .shRaisedSurface(SHColor.surfaceBubble, cornerRadius: SHRadius.bubble, elevation: .bubble)
    }
}

// MARK: - Expandable Thread Info Top Sheet (Tapping Top Thread Pill)

private struct ThreadInfoTopSheet: View {
    let session: UnifiedSession
    let stats: SessionStats?
    let messageCount: Int
    let isBusy: Bool
    let accentTint: Color
    /// False when a system popover hosts the card and provides the glass and dismissal.
    var drawsOwnSurface: Bool = true
    let onDismiss: () -> Void

    private var summaryCopy: String? {
        let candidates = [session.summary, session.lastUserText, session.preview]
        for raw in candidates {
            if let text = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                return text
            }
        }
        return nil
    }

    private var hostDescription: String {
        if let addr = session.hostAddress, !addr.isEmpty {
            let lbl = session.hostLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return lbl.isEmpty || lbl == addr ? addr : "\(lbl) (\(addr))"
        }
        if let tmux = session.tmuxTarget, !tmux.isEmpty {
            return "Local · tmux \(tmux)"
        }
        if let app = session.originApp {
            return app == .antigravityCli ? "Local · CLI" : "Local · Desktop"
        }
        return "Local machine"
    }

    private var shortCwd: String? {
        let trimmed = session.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != "~" else { return nil }
        if let range = trimmed.range(of: "/Users/") ?? trimmed.range(of: "/home/") {
            let after = trimmed[range.upperBound...]
            if let slash = after.firstIndex(of: "/") {
                return "~" + String(after[slash...])
            }
        }
        return trimmed
    }

    private static func formatDuration(_ totalSeconds: Int) -> String {
        let hrs = totalSeconds / 3600
        let mins = (totalSeconds % 3600) / 60
        if hrs >= 24 {
            let days = hrs / 24
            let remHrs = hrs % 24
            return remHrs > 0 ? "\(days)d \(remHrs)h" : "\(days)d"
        }
        if hrs > 0 {
            return mins > 0 ? "\(hrs)h \(mins)m" : "\(hrs)h"
        }
        return "\(max(1, mins))m"
    }

    private static func formatCost(_ usd: Double) -> String {
        if usd <= 0 { return "$0.00" }
        if usd < 0.01 { return "<$0.01" }
        return String(format: "$%.2f", usd)
    }

    // MARK: Pieces of the duration line, shown as separate rows

    private var startedLabel: String {
        let createdMs = session.createdAt > 0 ? session.createdAt : session.updatedAt
        return UsageMetrics.formatUpdatedAgo(createdMs)
    }

    private var spanLabel: String? {
        let createdMs = session.createdAt > 0 ? session.createdAt : session.updatedAt
        let spanSec = max(0, Int((max(session.updatedAt, createdMs) - createdMs) / 1000.0))
        return spanSec >= 60 ? Self.formatDuration(spanSec) : nil
    }

    private var activityCountLabel: String {
        if let stats, stats.turnCount > 0 {
            return stats.turnCount == 1 ? "1 turn" : "\(stats.turnCount) turns"
        }
        return messageCount == 1 ? "1 message" : "\(messageCount) messages"
    }

    private var modelName: String? {
        let model = session.model?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return model.isEmpty ? nil : model
    }

    private var modelChips: [String] {
        [session.reasoningEffort?.capitalized, session.permissionMode]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private var statusChip: (text: String, color: Color) {
        if isBusy { return ("Working", accentTint) }
        if session.status == .waitingInput { return ("Needs input", SHColor.statusWarning) }
        return ("Idle", SHColor.inkMuted)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: SHSpacing.lg) {
            header

            if let summaryCopy {
                Text(summaryCopy)
                    .font(.system(size: 13.5))
                    .foregroundStyle(SHColor.inkSecondary)
                    .lineSpacing(2)
                    .lineLimit(4)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            if let stats, stats.totalTokens > 0 {
                usageWell(stats)
            }

            detailRows
        }
        .padding(SHSpacing.lg + 2)
        .modifier(SHTopSheetSurface(drawsOwnSurface: drawsOwnSurface))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("thread.info.sheet")
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 12) {
            HarnessLogoView(harness: session.harness, size: 20)
                .frame(width: 40, height: 40)
                .background(accentTint.opacity(0.16), in: RoundedRectangle(cornerRadius: SHRadius.md, style: .continuous))

            VStack(alignment: .leading, spacing: 5) {
                Text(session.displayTitle)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(SHColor.inkPrimary)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 7) {
                    HStack(spacing: 5) {
                        Circle()
                            .fill(statusChip.color)
                            .frame(width: 6, height: 6)
                        Text(statusChip.text)
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(statusChip.color)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(statusChip.color.opacity(0.14), in: Capsule())

                    Text("Updated \(UsageMetrics.formatUpdatedAgo(session.updatedAt))")
                        .font(.system(size: 11.5))
                        .foregroundStyle(SHColor.inkMuted)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 0)

            if drawsOwnSurface {
                Button(action: onDismiss) {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(SHColor.inkMuted)
                        .frame(width: 28, height: 28)
                        .background(Color.white.opacity(0.08), in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close thread info")
            }
        }
    }

    private func usageWell(_ stats: SessionStats) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            if let pct = stats.contextUsedPercent, let window = stats.contextWindowTokens {
                let barTint = SHRadialGauge<EmptyView>.resolvedTint(base: accentTint, value: pct)
                VStack(alignment: .leading, spacing: 7) {
                    HStack(alignment: .firstTextBaseline) {
                        Label("Context", systemImage: "square.stack.3d.up")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(SHColor.inkSecondary)
                            .labelStyle(.titleAndIcon)
                        Spacer()
                        Text("\(Int(pct.rounded()))%")
                            .font(.system(size: 13, weight: .semibold).monospacedDigit())
                            .foregroundStyle(SHColor.inkPrimary)
                        Text("\(UsageMetrics.formatTokens(stats.contextUsedTokens)) of \(UsageMetrics.formatTokens(window))")
                            .font(.system(size: 11.5).monospacedDigit())
                            .foregroundStyle(SHColor.inkMuted)
                    }
                    GeometryReader { geo in
                        ZStack(alignment: .leading) {
                            Capsule().fill(Color.white.opacity(0.09))
                            Capsule()
                                .fill(barTint)
                                .frame(width: max(6, geo.size.width * CGFloat(min(pct, 100) / 100.0)))
                        }
                    }
                    .frame(height: 6)
                }

                Rectangle()
                    .fill(SHColor.lineHairline)
                    .frame(height: 1)
            } else if stats.contextUsedTokens > 0 {
                // The window size is unknown or contradicted by the usage, so show the amount
                // in context without a percentage or bar.
                HStack(alignment: .firstTextBaseline) {
                    Label("Context", systemImage: "square.stack.3d.up")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(SHColor.inkSecondary)
                        .labelStyle(.titleAndIcon)
                    Spacer()
                    Text("\(UsageMetrics.formatTokens(stats.contextUsedTokens)) in use")
                        .font(.system(size: 13, weight: .semibold).monospacedDigit())
                        .foregroundStyle(SHColor.inkPrimary)
                }
                .accessibilityIdentifier("thread.info.contextUnknownWindow")

                Rectangle()
                    .fill(SHColor.lineHairline)
                    .frame(height: 1)
            }

            HStack(alignment: .top, spacing: 0) {
                metricCell(label: "Input", value: UsageMetrics.formatTokens(stats.inputTokens))
                metricDivider
                metricCell(label: "Cached", value: UsageMetrics.formatTokens(stats.cacheReadTokens))
                metricDivider
                metricCell(label: "Output", value: UsageMetrics.formatTokens(stats.outputTokens))
                metricDivider
                metricCell(label: "Est. cost", value: Self.formatCost(stats.estimatedCostUsd))
            }
        }
        .padding(SHSpacing.md + 2)
        .background(Color.black.opacity(0.22), in: RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous)
                .strokeBorder(Color.white.opacity(0.06), lineWidth: 0.75)
        )
    }

    private var metricDivider: some View {
        Rectangle()
            .fill(SHColor.lineHairline)
            .frame(width: 1, height: 30)
    }

    private func metricCell(label: String, value: String) -> some View {
        VStack(spacing: 3) {
            Text(value)
                .font(.system(size: 14, weight: .semibold).monospacedDigit())
                .foregroundStyle(SHColor.inkPrimary)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
            Text(label)
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(SHColor.inkMuted)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
    }

    private var detailRows: some View {
        VStack(spacing: 10) {
            detailRow(icon: "clock", label: "Started", value: startedLabel)
            if let spanLabel {
                detailRow(icon: "timer", label: "Active for", value: "\(spanLabel) · \(activityCountLabel)")
            } else {
                detailRow(icon: "bubble.left.and.bubble.right", label: "Activity", value: activityCountLabel)
            }
            detailRow(icon: "desktopcomputer", label: "Host", value: hostDescription)
            if let shortCwd {
                detailRow(icon: "folder", label: "Folder", value: shortCwd, monospaced: true)
            }
            if let branch = session.gitBranch?.trimmingCharacters(in: .whitespacesAndNewlines), !branch.isEmpty {
                detailRow(icon: "arrow.triangle.branch", label: "Branch", value: branch, monospaced: true)
            }
            if let modelName {
                detailRow(icon: "cpu", label: "Model", value: modelName, chips: modelChips)
            }
        }
    }

    /// One labelled fact: icon and label in fixed columns on the left, the value right-aligned.
    private func detailRow(icon: String, label: String, value: String, monospaced: Bool = false, chips: [String] = []) -> some View {
        HStack(spacing: 10) {
            Image(systemName: icon)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(SHColor.inkMuted)
                .frame(width: 20)
            Text(label)
                .font(.system(size: 13))
                .foregroundStyle(SHColor.inkMuted)
                .lineLimit(1)
                .fixedSize()
            Spacer(minLength: 12)
            Text(value)
                .font(.system(size: 13, weight: .medium, design: monospaced ? .monospaced : .default))
                .foregroundStyle(SHColor.inkPrimary)
                .lineLimit(1)
                .truncationMode(.middle)
            ForEach(chips, id: \.self) { chip in
                Text(chip)
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(SHColor.inkSecondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(Color.white.opacity(0.09), in: Capsule())
                    .fixedSize()
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// The card's background. Inside the iOS 26 popover the system supplies the Liquid Glass, so
/// the card draws nothing of its own there.
private struct SHTopSheetSurface: ViewModifier {
    let drawsOwnSurface: Bool
    func body(content: Content) -> some View {
        if drawsOwnSurface {
            content.modifier(SHTopSheetGlassModifier())
        } else {
            content
        }
    }
}

private struct SHTopSheetGlassModifier: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content
                .glassEffect(.regular, in: RoundedRectangle(cornerRadius: SHRadius.panel, style: .continuous))
                .shadow(color: Color.black.opacity(0.45), radius: 18, y: 10)
        } else {
            content
                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: SHRadius.panel, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: SHRadius.panel, style: .continuous)
                        .strokeBorder(Color.white.opacity(0.12), lineWidth: 0.75)
                )
                .shadow(color: Color.black.opacity(0.45), radius: 18, y: 10)
        }
    }
}

/// Round floating surface for the scroll-to-bottom button: Liquid Glass where available.
private struct ScrollToBottomSurface: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.glassEffect(.regular.interactive(), in: Circle())
        } else {
            content
                .background(.ultraThinMaterial, in: Circle())
                .overlay(Circle().strokeBorder(Color.white.opacity(0.14), lineWidth: 0.75))
                .shadow(color: Color.black.opacity(0.35), radius: 8, y: 3)
        }
    }
}

// MARK: - Fork divider

/// "Forked from <source>" line the host inserts where a forked thread's own messages begin.
/// Tapping the source's name opens it (session:// links go through the app's openURL handler).
private struct ForkDividerView: View {
    @Environment(\.openURL) private var openURL
    let message: UnifiedMessage

    private var notice: (title: String, sourceId: String?) {
        for block in message.blocks {
            if case .notice(let title, let detail) = block {
                return (title.replacingOccurrences(of: "Forked from ", with: ""), detail)
            }
        }
        return ("another chat", nil)
    }

    var body: some View {
        let info = notice
        HStack(spacing: 10) {
            Rectangle().fill(SHColor.inkFaint.opacity(0.35)).frame(height: 1)
            HStack(spacing: 5) {
                Image(systemName: "arrow.triangle.branch")
                    .font(.system(size: 11, weight: .semibold))
                Text("Forked from \(info.title)")
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .font(SHTypography.caption)
            .foregroundStyle(SHColor.inkMuted)
            .layoutPriority(1)
            .contentShape(Rectangle())
            .onTapGesture {
                guard let id = info.sourceId,
                      let url = URL(string: "session://\(id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? id)")
                else { return }
                openURL(url)
            }
            Rectangle().fill(SHColor.inkFaint.opacity(0.35)).frame(height: 1)
        }
        .padding(.vertical, 6)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("thread.forkDivider")
    }
}

// MARK: - Synchronous UIKit prepend scroll anchor

#if canImport(UIKit)
/// Pins the enclosing `UIScrollView` to an exact message row's visual Y coordinate while earlier
/// messages prepend above it. Runs synchronously on `UIScrollView.contentSize` KVO, row layout,
/// and right before CoreAnimation commits the frame (`CFRunLoopObserver .beforeWaiting`), so
/// prepended content inserts silently above the viewport with zero downward jump or reflow below.
@MainActor
final class SHTranscriptPrependAnchorController {
    private(set) weak var scrollView: UIScrollView?
    private weak var anchorView: UIView?
    private var anchorMessageId: String?

    nonisolated(unsafe) private var contentSizeObservation: NSKeyValueObservation?
    nonisolated(unsafe) private var beforeWaitingObserver: CFRunLoopObserver?

    private(set) var isArmed: Bool = false
    private var armedAnchorId: String?
    private var hasAnchorBaseline: Bool = false
    private var pinnedViewportOffsetY: CGFloat = 0
    private var armedAnchorInitialContentY: CGFloat = 0
    private var armedContentHeight: CGFloat = 0
    private var armedOffsetY: CGFloat = 0
    private var isAdjusting: Bool = false

    deinit {
        contentSizeObservation?.invalidate()
        if let observer = beforeWaitingObserver {
            CFRunLoopObserverInvalidate(observer)
        }
    }

    func attach(scrollView sv: UIScrollView) {
        if scrollView === sv { return }
        contentSizeObservation?.invalidate()
        scrollView = sv
        contentSizeObservation = sv.observe(\.contentSize, options: [.new]) { [weak self] _, _ in
            MainActor.assumeIsolated {
                self?.reconcileIfArmed()
            }
        }
        if isArmed && armedContentHeight <= 0 {
            refreshBaseline()
        }
    }

    func attach(anchorView view: UIView, messageId: String) {
        if anchorView !== view || anchorMessageId != messageId {
            anchorView = view
            anchorMessageId = messageId
            if scrollView == nil, let found = Self.findEnclosingScrollView(from: view) {
                attach(scrollView: found)
            }
            if isArmed && messageId == armedAnchorId && !hasAnchorBaseline {
                refreshBaseline()
            }
        }
        if isArmed && messageId == armedAnchorId {
            reconcileIfArmed()
        }
    }

    func arm(anchorId: String?) {
        armedAnchorId = anchorId
        isArmed = true
        refreshBaseline()
        installBeforeWaitingObserver()
    }

    func refreshBaseline() {
        guard let sv = scrollView else { return }
        let minY = -sv.adjustedContentInset.top
        let restingOffsetY = max(minY, sv.contentOffset.y)
        armedContentHeight = sv.contentSize.height
        armedOffsetY = restingOffsetY
        if let anchor = anchorView, anchor.window != nil,
           let expectedId = armedAnchorId, anchorMessageId == expectedId {
            let anchorY = anchor.convert(CGPoint.zero, to: sv).y
            armedAnchorInitialContentY = anchorY
            pinnedViewportOffsetY = anchorY - restingOffsetY
            hasAnchorBaseline = true
        } else {
            hasAnchorBaseline = false
        }
    }

    func disarm() {
        isArmed = false
        armedAnchorId = nil
        hasAnchorBaseline = false
        removeBeforeWaitingObserver()
    }

    /// Pure offset calculation shared between live anchoring and unit tests.
    nonisolated static func targetContentOffsetY(
        currentAnchorContentY: CGFloat?,
        armedAnchorInitialContentY: CGFloat,
        pinnedViewportOffsetY: CGFloat,
        currentContentHeight: CGFloat,
        armedContentHeight: CGFloat,
        armedOffsetY: CGFloat,
        containerHeight: CGFloat,
        adjustedTopInset: CGFloat,
        adjustedBottomInset: CGFloat
    ) -> CGFloat? {
        let rawTargetY: CGFloat
        if let anchorY = currentAnchorContentY {
            // Exact anchor row coordinate: ignores any concurrent streaming growth below the
            // viewport (even while the earlier-messages network request is still in flight).
            let anchorDelta = anchorY - armedAnchorInitialContentY
            guard abs(anchorDelta) > 0.25 else { return nil }
            rawTargetY = anchorY - pinnedViewportOffsetY
        } else {
            guard armedContentHeight > 0 else { return nil }
            let heightDelta = currentContentHeight - armedContentHeight
            guard abs(heightDelta) > 0.25 else { return nil }
            rawTargetY = armedOffsetY + heightDelta
        }
        let minY = -adjustedTopInset
        let maxY = max(minY, currentContentHeight + adjustedBottomInset - containerHeight)
        return min(maxY, max(minY, rawTargetY))
    }

    func reconcileIfArmed() {
        guard isArmed, !isAdjusting, let sv = scrollView else { return }
        // Never fight the user's finger or momentum scroll.
        guard !sv.isTracking, !sv.isDragging, !sv.isDecelerating else { return }
        guard sv.bounds.height > 0, sv.contentSize.height > 0 else { return }

        let liveAnchorY: CGFloat? = {
            guard hasAnchorBaseline,
                  let anchor = anchorView,
                  anchor.window != nil,
                  let expectedId = armedAnchorId,
                  anchorMessageId == expectedId else {
                return nil
            }
            return anchor.convert(CGPoint.zero, to: sv).y
        }()

        guard let targetY = Self.targetContentOffsetY(
            currentAnchorContentY: liveAnchorY,
            armedAnchorInitialContentY: armedAnchorInitialContentY,
            pinnedViewportOffsetY: pinnedViewportOffsetY,
            currentContentHeight: sv.contentSize.height,
            armedContentHeight: armedContentHeight,
            armedOffsetY: armedOffsetY,
            containerHeight: sv.bounds.height,
            adjustedTopInset: sv.adjustedContentInset.top,
            adjustedBottomInset: sv.adjustedContentInset.bottom
        ) else {
            return
        }

        guard abs(sv.contentOffset.y - targetY) > 0.25 else { return }
        isAdjusting = true
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: targetY)
        CATransaction.commit()
        isAdjusting = false
    }

    private func installBeforeWaitingObserver() {
        guard beforeWaitingObserver == nil else { return }
        // Order 1_999_000 runs right before CoreAnimation's implicit transaction commit (2_000_000)
        // on the main runloop, guaranteeing zero single-frame flash after SwiftUI lays out prepends.
        let observer = CFRunLoopObserverCreateWithHandler(
            kCFAllocatorDefault,
            CFRunLoopActivity.beforeWaiting.rawValue,
            true,
            1_999_000
        ) { [weak self] _, _ in
            MainActor.assumeIsolated {
                self?.reconcileIfArmed()
            }
        }
        if let observer {
            beforeWaitingObserver = observer
            CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
        }
    }

    private func removeBeforeWaitingObserver() {
        if let observer = beforeWaitingObserver {
            CFRunLoopObserverInvalidate(observer)
            beforeWaitingObserver = nil
        }
    }

    static func findEnclosingScrollView(from view: UIView) -> UIScrollView? {
        var cursor = view.superview
        while let current = cursor {
            if let sv = current as? UIScrollView {
                return sv
            }
            cursor = current.superview
        }
        return nil
    }
}

struct SHTranscriptScrollViewProbe: UIViewRepresentable {
    let controller: SHTranscriptPrependAnchorController

    func makeUIView(context: Context) -> ProbeView {
        let view = ProbeView()
        view.controller = controller
        return view
    }

    func updateUIView(_ uiView: ProbeView, context: Context) {
        uiView.controller = controller
        uiView.attachIfPossible()
    }

    final class ProbeView: UIView {
        weak var controller: SHTranscriptPrependAnchorController?

        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
            backgroundColor = .clear
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError() }

        override func didMoveToSuperview() {
            super.didMoveToSuperview()
            attachIfPossible()
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            attachIfPossible()
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            attachIfPossible()
            controller?.reconcileIfArmed()
        }

        func attachIfPossible() {
            guard let sv = SHTranscriptPrependAnchorController.findEnclosingScrollView(from: self) else { return }
            controller?.attach(scrollView: sv)
        }
    }
}

struct SHTranscriptAnchorRowProbe: UIViewRepresentable {
    let messageId: String
    let controller: SHTranscriptPrependAnchorController

    func makeUIView(context: Context) -> AnchorView {
        let view = AnchorView()
        view.messageId = messageId
        view.controller = controller
        return view
    }

    func updateUIView(_ uiView: AnchorView, context: Context) {
        uiView.messageId = messageId
        uiView.controller = controller
        uiView.attachIfPossible()
    }

    final class AnchorView: UIView {
        var messageId: String = ""
        weak var controller: SHTranscriptPrependAnchorController?

        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
            backgroundColor = .clear
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError() }

        override func didMoveToSuperview() {
            super.didMoveToSuperview()
            attachIfPossible()
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            attachIfPossible()
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            attachIfPossible()
            controller?.reconcileIfArmed()
        }

        func attachIfPossible() {
            guard !messageId.isEmpty else { return }
            controller?.attach(anchorView: self, messageId: messageId)
        }
    }
}
#else
@MainActor
final class SHTranscriptPrependAnchorController {
    func arm(anchorId: String?) {}
    func refreshBaseline() {}
    func disarm() {}
    func reconcileIfArmed() {}
}

private struct SHTranscriptScrollViewProbe: View {
    let controller: SHTranscriptPrependAnchorController
    var body: some View { Color.clear }
}

private struct SHTranscriptAnchorRowProbe: View {
    let messageId: String
    let controller: SHTranscriptPrependAnchorController
    var body: some View { Color.clear }
}
#endif
