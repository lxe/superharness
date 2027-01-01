import AVFoundation
import AVKit
#if canImport(PDFKit)
import PDFKit
#endif
import Photos
import SwiftUI
#if canImport(WebKit)
import WebKit
#endif

public struct RootView: View {
    @Bindable var store: AppStore
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.scenePhase) private var scenePhase
    @State private var navigationPath: [DetailRoute] = []
    @State private var columnVisibility: NavigationSplitViewVisibility = .all

    public init(store: AppStore) {
        self.store = store
    }

    public var body: some View {
        Group {
            if store.needsPairing {
                // A fresh install, or a phone the desktop unpaired: nothing else is reachable
                // until it is paired.
                PairingView(store: store)
            } else if sizeClass == .regular {
                splitLayout
            } else {
                compactLayout
            }
        }
        .background { SHColor.surfaceCanvas.ignoresSafeArea(.all) }
        .onAppear {
            #if canImport(UIKit)
            let canvas = UIColor(SHColor.surfaceCanvas)
            for scene in UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }) {
                for window in scene.windows {
                    window.backgroundColor = canvas
                }
            }
            #endif
        }
        .onChange(of: sizeClass, initial: true) { _, next in
            store.isSplitLayoutActive = (next == .regular)
        }
        .onChange(of: scenePhase) { oldPhase, newPhase in
            if newPhase == .background {
                Task { await store.handleScenePhaseChanged(.background) }
            } else if newPhase == .inactive {
                Task { await store.handleScenePhaseChanged(.inactive) }
            } else if newPhase == .active, oldPhase == .background || oldPhase == .inactive {
                Task { await store.handleScenePhaseChanged(.active) }
            }
        }
        .onChange(of: store.sessions.count) { _, _ in
            applyPendingInitialRouteIfNeeded()
        }
        .onChange(of: store.pendingInitialSessionId, initial: true) { _, _ in
            applyPendingInitialRouteIfNeeded()
        }
        .onChange(of: store.pendingInitialRoute, initial: true) { _, _ in
            applyPendingInitialRouteIfNeeded()
        }
        .onChange(of: store.detailRoute, initial: true) { _, newRoute in
            guard sizeClass != .regular else { return }
            if let newRoute {
                if navigationPath.last != newRoute {
                    navigationPath = [newRoute]
                }
            } else if !navigationPath.isEmpty {
                navigationPath = []
            }
        }
        .onChange(of: navigationPath) { oldPath, newPath in
            guard sizeClass != .regular else { return }
            if !oldPath.isEmpty && newPath.isEmpty && store.detailRoute != nil {
                store.clearDetailRoute()
            }
        }
        .sheet(isPresented: $store.isUsageSheetPresented) {
            UsageSheetView(store: store, initialTarget: store.usageSheetTarget)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $store.isHostSettingsSheetPresented) {
            HostConnectionSheet(store: store)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $store.isAddMachineSheetPresented) {
            PairingView(store: store, isAdditional: true)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .environment(\.openURL, OpenURLAction { url in
            if store.openSessionLink(url) || store.openFileLink(url) {
                return .handled
            }
            return .systemAction
        })
        .environment(\.shMarkdownMedia, markdownMediaContext)
        .sheet(item: $store.filePreviewTarget) { target in
            FilePreviewSheet(store: store, initialTarget: target)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        // Tapped images open in our native SwiftUI full-screen cover (with chrome shown by default,
        // single-tap to toggle chrome, pinch-zoom/pan, and clean swipe/button dismiss straight back
        // to the chat without disrupting SwiftUI's NavigationStack).
        .fullScreenCover(item: imageLightboxBinding) { payload in
            ImageLightboxView(payload: payload) { path in
                await store.loadMediaData(path: path, forceRevalidate: true)
            }
        }
        // Tapped videos open in our native AVPlayerViewController full-screen cover with
        // system playback controls (play/pause, scrub, AirPlay, PiP) plus native Share & Save to Photos.
        .fullScreenCover(item: videoLightboxBinding) { payload in
            VideoLightboxView(store: store, payload: payload)
        }
    }

    private var markdownMediaContext: SHMarkdownMediaContext {
        SHMarkdownMediaContext(
            baseDirectory: nil,
            loadImageData: { [store] path, maxWidth in
                await store.loadMediaData(path: path, maxWidth: maxWidth)
            },
            onOpenImage: { [store] path, caption in
                if SHWebPreviewSupport.isSVGPath(path) {
                    store.filePreviewTarget = FilePreviewTarget(path: path)
                    return
                }
                let title = (caption?.isEmpty == false ? caption! : (path as NSString).lastPathComponent)
                store.lightboxPayload = LightboxPayload(title: title, dataUrl: nil, path: path)
            },
            loadEmbedHTML: { [store] path in
                let data = try await store.downloadHostFile(path: path)
                return String(decoding: data, as: UTF8.self)
            },
            onOpenEmbed: { [store] path in
                store.filePreviewTarget = FilePreviewTarget(path: path)
            }
        )
    }

    private var imageLightboxBinding: Binding<LightboxPayload?> {
        Binding(
            get: {
                guard store.filePreviewTarget == nil else { return nil }
                return store.lightboxPayload.flatMap { $0.isVideo ? nil : $0 }
            },
            set: { next in
                if next == nil { store.lightboxPayload = nil }
            }
        )
    }

    private var videoLightboxBinding: Binding<LightboxPayload?> {
        Binding(
            get: {
                guard store.filePreviewTarget == nil else { return nil }
                return store.lightboxPayload.flatMap { $0.isVideo ? $0 : nil }
            },
            set: { next in
                if next == nil { store.lightboxPayload = nil }
            }
        )
    }

    // MARK: - iPad NavigationSplitView

    private var splitLayout: some View {
        NavigationSplitView(columnVisibility: $columnVisibility) {
            SessionListView(store: store, keepsSelectionHighlight: true) { sessionId in
                store.selectSession(sessionId)
            }
            .navigationSplitViewColumnWidth(min: 310, ideal: 350, max: 420)
        } detail: {
            detailContent(for: store.detailRoute ?? store.activeSession.map { .session($0.id) })
        }
        .navigationSplitViewStyle(.balanced)
    }

    // MARK: - iPhone NavigationStack

    private var compactLayout: some View {
        NavigationStack(path: $navigationPath) {
            SessionListView(store: store) { sessionId in
                store.selectSession(sessionId)
                let route = DetailRoute.session(sessionId)
                if navigationPath.last != route {
                    navigationPath = [route]
                }
            }
            .navigationDestination(for: DetailRoute.self) { route in
                detailContent(for: route)
            }
        }
    }

    @ViewBuilder
    private func detailContent(for route: DetailRoute?) -> some View {
        switch route {
        case .draft(let harness):
            DraftChatView(store: store, initialHarness: harness) { newSessionId in
                store.selectSession(newSessionId)
                if sizeClass != .regular {
                    navigationPath = [.session(newSessionId)]
                }
            }
        case .session(let sessionId):
            if let session = store.sessions.first(where: { $0.id == sessionId }) {
                SessionDetailView(store: store, session: session)
            } else {
                emptyDetailView
            }
        case nil:
            emptyDetailView
        }
    }

    private func applyPendingInitialRouteIfNeeded() {
        if let initialRoute = store.pendingInitialRoute {
            store.pendingInitialRoute = nil
            store.detailRoute = initialRoute
            if sizeClass != .regular, navigationPath.last != initialRoute {
                navigationPath = [initialRoute]
            }
            return
        }

        guard let targetId = store.pendingInitialSessionId,
              let matched = store.sessions.first(where: { $0.id == targetId || $0.nativeId == targetId }) else {
            return
        }
        store.pendingInitialSessionId = nil
        store.selectSession(matched.id)
        if sizeClass != .regular, navigationPath.last != .session(matched.id) {
            navigationPath = [.session(matched.id)]
        }
    }

    private var emptyDetailView: some View {
        VStack(spacing: SHSpacing.md) {
            HarnessLogoView(harness: .master, size: 34)
            Text("Select a Session")
                .font(SHTypography.title)
                .foregroundStyle(SHColor.inkPrimary)
            Text("Pick any Antigravity, Codex, Claude, or Master session to inspect its live transcript.")
                .font(SHTypography.caption)
                .foregroundStyle(SHColor.inkMuted)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 280)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(SHColor.surfaceCanvas)
    }
}

// MARK: - Subtle Connection Status Pill

/// The Superharness mark in the top bar. It opens Settings, and its glyph is the status: the
/// mark when all is well, sync arrows while the app is fetching from the host, and a yellow
/// warning mark when the host cannot be reached. It morphs between these.
public struct ConnectionStatusPill: View {
    public let health: ConnectionHealth
    public var isSyncing: Bool = false
    /// The host has stayed unreachable for `problemGrace` (tracked by the store, so a view
    /// rebuild or a brief reconnect cannot restart the grace period).
    public var offlineConfirmed: Bool = false
    /// With two or more machines the button opens a menu: the machines, then Settings.
    public var machines: [PairedMachine] = []
    public var activeMachineId: String = ""
    public var onSwitchMachine: (String) -> Void = { _ in }
    public var onPairAnother: () -> Void = {}
    public let action: () -> Void

    public init(
        health: ConnectionHealth,
        isSyncing: Bool = false,
        offlineConfirmed: Bool = false,
        machines: [PairedMachine] = [],
        activeMachineId: String = "",
        onSwitchMachine: @escaping (String) -> Void = { _ in },
        onPairAnother: @escaping () -> Void = {},
        action: @escaping () -> Void
    ) {
        self.health = health
        self.isSyncing = isSyncing
        self.offlineConfirmed = offlineConfirmed
        self.machines = machines
        self.activeMachineId = activeMachineId
        self.onSwitchMachine = onSwitchMachine
        self.onPairAnother = onPairAnother
        self.action = action
    }

    public enum Glyph: Equatable, Sendable {
        case settings, syncing, problem

        public var symbolName: String {
            switch self {
            case .settings: return "gearshape"
            case .syncing: return "arrow.triangle.2.circlepath"
            case .problem: return "exclamationmark.triangle.fill"
            }
        }
    }

    /// How long the host must stay unreachable before the warning appears. Returning from the
    /// background always starts with a dropped connection that is restored within a second or
    /// two; the sync arrows cover that, so the warning does not flash.
    public static let problemGrace: Duration = .seconds(4)

    /// A confirmed problem outranks syncing: while the host is unreachable the app keeps
    /// retrying, and the warning should stay put instead of alternating with the sync arrows.
    /// Until the problem is confirmed, the app is reconnecting, which reads as syncing.
    nonisolated public static func glyph(health: ConnectionHealth, isSyncing: Bool, offlineConfirmed: Bool = true) -> Glyph {
        if case .offline = health { return offlineConfirmed ? .problem : .syncing }
        if isSyncing || health == .connecting { return .syncing }
        return .settings
    }

    public var body: some View {
        let glyph = Self.debugForcedGlyph ?? Self.glyph(health: health, isSyncing: isSyncing, offlineConfirmed: offlineConfirmed)
        Group {
            if machines.count > 1 {
                Menu {
                    Section("Machines") {
                        Picker(
                            "Machines",
                            selection: Binding(
                                get: { activeMachineId },
                                set: { newId in
                                    if newId != activeMachineId {
                                        onSwitchMachine(newId)
                                    }
                                }
                            )
                        ) {
                            ForEach(machines) { machine in
                                Label(machine.displayName, systemImage: machine.symbolName)
                                    .tag(machine.id)
                            }
                        }
                        .pickerStyle(.inline)
                    }
                    Button(action: onPairAnother) {
                        Label("Pair", image: "GlyphComputerPlus")
                    }
                    Button(action: action) {
                        Label("Settings", systemImage: "gearshape")
                    }
                } label: {
                    glyphView(glyph)
                }
            } else {
                Button(action: action) {
                    glyphView(glyph)
                }
            }
        }
        .accessibilityLabel("Settings · \(accessibilityStatus(glyph))")
        .accessibilityIdentifier("header.status")
        .accessibilityValue(String(describing: glyph))
    }

    private func glyphView(_ glyph: Glyph) -> some View {
        ZStack {
            if glyph == .settings {
                SHToolbarLogo()
                    .transition(.scale(scale: 0.6).combined(with: .opacity))
            } else if glyph == .syncing {
                Image(systemName: glyph.symbolName)
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(SHColor.porcelain)
                    .symbolEffect(.rotate, options: .repeat(.continuous))
                    .transition(.scale(scale: 0.6).combined(with: .opacity))
            } else {
                // Its own view, so the warning never inherits the sync arrows' rotation.
                Image(systemName: glyph.symbolName)
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(SHColor.statusWarning)
                    .transition(.scale(scale: 0.6).combined(with: .opacity))
            }
        }
        .frame(width: 30, height: 30)
        .contentShape(Circle())
        .animation(.spring(response: 0.32, dampingFraction: 0.8), value: glyph)
    }

    /// UI checks set `SH_DEBUG_STATUS_GLYPH` to `syncing` or `problem` to show that state.
    private static let debugForcedGlyph: Glyph? = {
        #if DEBUG
        switch ProcessInfo.processInfo.environment["SH_DEBUG_STATUS_GLYPH"] {
        case "syncing": return .syncing
        case "problem": return .problem
        default: return nil
        }
        #else
        return nil
        #endif
    }()

    private func accessibilityStatus(_ glyph: Glyph) -> String {
        switch glyph {
        case .settings: return health.label
        case .syncing: return "Syncing"
        case .problem: return "Host unreachable"
        }
    }
}

// MARK: - Native iOS Video Player (AVPlayerViewController + Chrome)

#if canImport(UIKit)
private struct SHNativeAVPlayerView: UIViewControllerRepresentable {
    let player: AVPlayer

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let controller = AVPlayerViewController()
        controller.player = player
        controller.showsPlaybackControls = true
        controller.allowsPictureInPicturePlayback = true
        controller.entersFullScreenWhenPlaybackBegins = false
        controller.exitsFullScreenWhenPlaybackEnds = false
        controller.view.backgroundColor = .black
        return controller
    }

    func updateUIViewController(_ controller: AVPlayerViewController, context: Context) {
        if controller.player !== player {
            controller.player = player
        }
    }
}
#endif

@MainActor
@Observable
final class SHVideoPlayerController {
    enum PlaybackState: Equatable {
        case loading
        case ready
        case failed(String)
    }

    var player: AVPlayer?
    var state: PlaybackState = .loading
    var downloadedFileURL: URL?
    var isDownloading: Bool = false
    var isSavingToPhotos: Bool = false
    var savedToPhotos: Bool = false
    var actionError: String? = nil

    @ObservationIgnored private var statusObservation: NSKeyValueObservation?
    @ObservationIgnored private var activePath: String = ""
    @ObservationIgnored private var triedLocalFallback: Bool = false
    @ObservationIgnored private var tempURLs: [URL] = []

    func load(path: String, fileName: String, store: AppStore, autoPlay: Bool) {
        stop(keepTempFiles: false)
        activePath = path
        triedLocalFallback = false
        state = .loading
        actionError = nil
        savedToPhotos = false

        #if canImport(UIKit)
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback, options: [])
        try? AVAudioSession.sharedInstance().setActive(true)
        #endif

        guard let stream = store.mediaStreamRequest(path: path) else {
            state = .failed("Unable to reach the desktop host to stream this video.")
            return
        }

        let asset = AVURLAsset(
            url: stream.url,
            options: stream.headers.isEmpty ? nil : ["AVURLAssetHTTPHeaderFieldsKey": stream.headers]
        )
        let item = AVPlayerItem(asset: asset)
        let avPlayer = AVPlayer(playerItem: item)
        self.player = avPlayer
        observe(item: item, path: path, fileName: fileName, store: store, autoPlay: autoPlay)
    }

    private func observe(
        item: AVPlayerItem,
        path: String,
        fileName: String,
        store: AppStore,
        autoPlay: Bool
    ) {
        statusObservation?.invalidate()
        statusObservation = item.observe(\.status, options: [.initial, .new]) { [weak self] observedItem, _ in
            let status = observedItem.status
            let errorMessage = observedItem.error?.localizedDescription
            Task { @MainActor [weak self] in
                guard let self, self.activePath == path else { return }
                switch status {
                case .readyToPlay:
                    self.state = .ready
                    if autoPlay {
                        self.player?.play()
                    }
                case .failed:
                    if !self.triedLocalFallback {
                        self.triedLocalFallback = true
                        await self.tryLocalFileFallback(
                            path: path,
                            fileName: fileName,
                            store: store,
                            autoPlay: autoPlay,
                            originalError: errorMessage
                        )
                    } else {
                        let ext = (path as NSString).pathExtension.uppercased()
                        let hint = ["WEBM", "MKV", "AVI"].contains(ext)
                            ? "\(ext) videos aren't natively playable on iOS. Use Download & Share to save or open in another app."
                            : (errorMessage ?? "Couldn't play this video.")
                        self.state = .failed(hint)
                    }
                case .unknown:
                    break
                @unknown default:
                    break
                }
            }
        }
    }

    private func tryLocalFileFallback(
        path: String,
        fileName: String,
        store: AppStore,
        autoPlay: Bool,
        originalError: String?
    ) async {
        do {
            let localURL = try await ensureLocalFile(path: path, fileName: fileName, store: store)
            guard activePath == path else { return }
            let localItem = AVPlayerItem(url: localURL)
            if let player {
                player.replaceCurrentItem(with: localItem)
            } else {
                player = AVPlayer(playerItem: localItem)
            }
            observe(item: localItem, path: path, fileName: fileName, store: store, autoPlay: autoPlay)
        } catch {
            guard activePath == path else { return }
            state = .failed(originalError ?? error.localizedDescription)
        }
    }

    func ensureLocalFile(path: String, fileName: String, store: AppStore) async throws -> URL {
        if let existing = downloadedFileURL, FileManager.default.fileExists(atPath: existing.path) {
            return existing
        }
        isDownloading = true
        actionError = nil
        defer { isDownloading = false }
        let data = try await store.downloadHostFile(path: path)
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("sh-video-downloads", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let fallbackName = (path as NSString).lastPathComponent
        let baseName = fileName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? (fallbackName.isEmpty ? "video.mp4" : fallbackName)
            : fileName
        let safeName = baseName.replacingOccurrences(of: "/", with: "_")
        let outURL = dir.appendingPathComponent("\(UUID().uuidString.prefix(8))-\(safeName)")
        try data.write(to: outURL, options: .atomic)
        downloadedFileURL = outURL
        tempURLs.append(outURL)
        return outURL
    }

    func saveToPhotos(path: String, fileName: String, store: AppStore) async {
        guard !isSavingToPhotos else { return }
        isSavingToPhotos = true
        actionError = nil
        defer { isSavingToPhotos = false }
        do {
            let localURL = try await ensureLocalFile(path: path, fileName: fileName, store: store)
            let auth = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
            guard auth == .authorized || auth == .limited else {
                actionError = "Photo Library access denied. Enable Add Photos permission in Settings or use Share."
                return
            }
            try await PHPhotoLibrary.shared().performChanges {
                PHAssetChangeRequest.creationRequestForAssetFromVideo(atFileURL: localURL)
            }
            savedToPhotos = true
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(2.2))
                self?.savedToPhotos = false
            }
        } catch {
            actionError = error.localizedDescription
        }
    }

    func stop(keepTempFiles: Bool = false) {
        statusObservation?.invalidate()
        statusObservation = nil
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
        activePath = ""
        if !keepTempFiles {
            for url in tempURLs {
                try? FileManager.default.removeItem(at: url)
            }
            tempURLs.removeAll()
            downloadedFileURL = nil
        }
    }
}

private struct SHVideoPlayerSurface: View {
    let store: AppStore
    let path: String
    let fileName: String
    let sizeBytes: Int?
    let controller: SHVideoPlayerController
    let onShare: () -> Void

    var body: some View {
        ZStack {
            Color.black

            switch controller.state {
            case .failed(let message):
                VStack(spacing: 14) {
                    Image(systemName: "film")
                        .font(.system(size: 34))
                        .foregroundStyle(SHColor.inkMuted)
                    Text(fileName)
                        .font(SHTypography.label.weight(.semibold))
                        .foregroundStyle(SHColor.inkPrimary)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                    Text(message)
                        .font(SHTypography.caption)
                        .foregroundStyle(SHColor.inkMuted)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 28)
                    if let sizeBytes, sizeBytes > 0 {
                        Text(ByteCountFormatter.string(fromByteCount: Int64(sizeBytes), countStyle: .file))
                            .font(SHTypography.micro.monospacedDigit())
                            .foregroundStyle(SHColor.inkFaint)
                    }
                    Button {
                        onShare()
                    } label: {
                        HStack(spacing: 8) {
                            if controller.isDownloading {
                                ProgressView()
                                    .controlSize(.small)
                                    .tint(SHColor.surfaceCanvas)
                            } else {
                                Image(systemName: "square.and.arrow.up")
                            }
                            Text(controller.isDownloading ? "Downloading…" : "Download & Share")
                                .font(SHTypography.label.weight(.semibold))
                        }
                        .foregroundStyle(SHColor.surfaceCanvas)
                        .padding(.horizontal, 20)
                        .padding(.vertical, 11)
                        .background(SHColor.porcelain, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(controller.isDownloading)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(SHColor.surfaceCanvas)

            case .loading, .ready:
                #if canImport(UIKit)
                if let player = controller.player {
                    SHNativeAVPlayerView(player: player)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .ignoresSafeArea(edges: .bottom)
                }
                #endif
                if controller.state == .loading {
                    VStack(spacing: 10) {
                        ProgressView()
                            .tint(SHColor.inkPrimary)
                        Text("Loading video…")
                            .font(SHTypography.caption)
                            .foregroundStyle(SHColor.inkSecondary)
                    }
                    .padding(.horizontal, 18)
                    .padding(.vertical, 12)
                    .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
                    .allowsHitTesting(false)
                }
            }
        }
        .overlay(alignment: .bottom) {
            if controller.savedToPhotos {
                Label("Saved to Photos", systemImage: "checkmark.circle.fill")
                    .font(SHTypography.caption.weight(.semibold))
                    .foregroundStyle(SHColor.inkPrimary)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(.ultraThinMaterial, in: Capsule())
                    .padding(.bottom, 24)
                    .transition(.opacity.combined(with: .move(edge: .bottom)))
            } else if let err = controller.actionError {
                Text(err)
                    .font(SHTypography.caption)
                    .foregroundStyle(SHColor.statusDanger)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(SHColor.surfaceRaised, in: RoundedRectangle(cornerRadius: SHRadius.md, style: .continuous))
                    .padding(.horizontal, 20)
                    .padding(.bottom, 24)
            }
        }
        .animation(.easeInOut(duration: 0.2), value: controller.savedToPhotos)
    }
}

/// Full-screen native video player (sibling of `ImageLightboxView`) with iOS AVPlayerViewController
/// playback chrome plus native Save to Photos and Share controls in the top bar.
private struct VideoLightboxView: View {
    let store: AppStore
    let payload: LightboxPayload

    @Environment(\.dismiss) private var dismiss
    @State private var controller = SHVideoPlayerController()
    @State private var shareFileURL: URL? = nil

    private var videoPath: String { payload.path ?? "" }
    private var displayName: String {
        let trimmed = payload.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        let last = (videoPath as NSString).lastPathComponent
        return last.isEmpty ? "Video" : last
    }

    var body: some View {
        NavigationStack {
            SHVideoPlayerSurface(
                store: store,
                path: videoPath,
                fileName: displayName,
                sizeBytes: nil,
                controller: controller,
                onShare: {
                    Task { await prepareAndShare() }
                }
            )
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbarBackground(Color.black.opacity(0.75), for: .navigationBar)
            .toolbarColorScheme(.dark, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        dismiss()
                    } label: {
                        Image(systemName: "xmark")
                    }
                    .accessibilityLabel("Close")
                    .accessibilityIdentifier("videoLightbox.close")
                }

                ToolbarItem(placement: .principal) {
                    Text(displayName)
                        .font(SHTypography.label)
                        .foregroundStyle(SHColor.inkPrimary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }

                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        Task {
                            await controller.saveToPhotos(
                                path: videoPath,
                                fileName: displayName,
                                store: store
                            )
                        }
                    } label: {
                        if controller.isSavingToPhotos {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Image(systemName: controller.savedToPhotos ? "checkmark" : "square.and.arrow.down")
                                .foregroundStyle(controller.savedToPhotos ? SHColor.statusSuccess : SHColor.inkPrimary)
                        }
                    }
                    .disabled(controller.isSavingToPhotos || videoPath.isEmpty)
                    .accessibilityLabel("Save video to Photos")

                    Button {
                        Task { await prepareAndShare() }
                    } label: {
                        if controller.isDownloading && !controller.isSavingToPhotos {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Image(systemName: "square.and.arrow.up")
                        }
                    }
                    .disabled(controller.isDownloading || videoPath.isEmpty)
                    .accessibilityLabel("Share or Save Video")
                }
            }
        }
        .task(id: videoPath) {
            guard !videoPath.isEmpty else { return }
            controller.load(path: videoPath, fileName: displayName, store: store, autoPlay: true)
        }
        .onDisappear {
            controller.stop()
        }
        .sheet(isPresented: Binding(
            get: { shareFileURL != nil },
            set: { if !$0 { shareFileURL = nil } }
        )) {
            if let url = shareFileURL {
                SHFileShareSheet(url: url)
                    .ignoresSafeArea()
            }
        }
    }

    private func prepareAndShare() async {
        guard !videoPath.isEmpty else { return }
        do {
            shareFileURL = try await controller.ensureLocalFile(
                path: videoPath,
                fileName: displayName,
                store: store
            )
        } catch {
            controller.actionError = error.localizedDescription
        }
    }
}

// MARK: - Mobile Host File Preview Sheet

private struct FilePreviewSheet: View {
    let store: AppStore
    let initialTarget: FilePreviewTarget

    @Environment(\.dismiss) private var dismiss
    @State private var navStack: [FilePreviewTarget] = []
    @State private var preview: FilePreviewData? = nil
    @State private var highlightedDoc: SHCodeSyntaxHighlighter.HighlightedDocument? = nil
    @State private var imageData: Data? = nil
    @State private var pdfData: Data? = nil
    #if canImport(PDFKit)
    @State private var pdfDocument: PDFDocument? = nil
    #endif
    @State private var pdfLoadError: String? = nil
    @State private var pdfCurrentPage: Int = 1
    @State private var pdfPageCount: Int = 0
    @State private var webDocumentData: Data? = nil
    @State private var webLoadError: String? = nil
    @State private var webReloadNonce: Int = 0
    @State private var svgBackdrop: SHSVGBackdrop = .light
    @State private var isLoading: Bool = true
    @State private var loadError: String? = nil
    @State private var showRawSource: Bool = false
    @State private var wrapLines: Bool = false
    @State private var copiedFeedback: String? = nil
    @State private var inlineLightboxPayload: LightboxPayload? = nil
    @State private var isDownloadingFile: Bool = false
    @State private var downloadError: String? = nil
    @State private var shareFileURL: URL? = nil
    @State private var videoController = SHVideoPlayerController()

    private var activeTarget: FilePreviewTarget {
        navStack.last ?? initialTarget
    }

    private var isVideoPreview: Bool {
        preview?.kind == "video" || LightboxPayload.isVideoPath(activeTarget.path)
    }

    private var isPDFPreview: Bool {
        preview?.kind == "pdf" || SHPDFPreviewSupport.isPDFPath(activeTarget.path)
    }

    private var isHTMLPreview: Bool {
        preview?.kind == "html" || SHWebPreviewSupport.isHTMLPath(activeTarget.path)
    }

    private var isSVGPreview: Bool {
        preview?.kind == "svg" || SHWebPreviewSupport.isSVGPath(activeTarget.path)
    }

    private var isDirectoryPreview: Bool {
        preview?.isDirectory == true || preview?.kind == "directory"
    }

    private var isRenderableSourcePreview: Bool {
        preview?.kind == "markdown" || isHTMLPreview || isSVGPreview
    }

    private var sourceTextContent: String? {
        if let content = preview?.content, !content.isEmpty {
            return content
        }
        if let webDocumentData, let decoded = String(data: webDocumentData, encoding: .utf8), !decoded.isEmpty {
            return decoded
        }
        return nil
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                pathBreadcrumbBar
                Divider().overlay(SHColor.lineSubtle)
                if let downloadError {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(SHColor.statusWarning)
                        Text(downloadError)
                            .font(SHTypography.caption)
                            .foregroundStyle(SHColor.inkPrimary)
                            .lineLimit(2)
                        Spacer(minLength: 4)
                        Button {
                            self.downloadError = nil
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(SHColor.inkMuted)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(SHColor.statusDanger.opacity(0.14))
                    Divider().overlay(SHColor.lineSubtle)
                }
                contentBody
            }
            .background(SHColor.surfaceCanvas)
            .navigationTitle(activeTarget.fileName)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if navStack.count > 1 {
                        Button {
                            navStack.removeLast()
                        } label: {
                            HStack(spacing: 3) {
                                Image(systemName: "chevron.left")
                                Text("Back")
                            }
                        }
                    }
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if isSVGPreview && !showRawSource && preview != nil {
                        Menu {
                            ForEach(SHSVGBackdrop.allCases) { option in
                                Button {
                                    svgBackdrop = option
                                } label: {
                                    if svgBackdrop == option {
                                        Label(option.label, systemImage: "checkmark")
                                    } else {
                                        Text(option.label)
                                    }
                                }
                            }
                        } label: {
                            Image(systemName: svgBackdrop.iconName)
                        }
                        .accessibilityLabel("SVG Canvas Background")
                    }
                    if isRenderableSourcePreview && preview != nil {
                        Button {
                            showRawSource.toggle()
                        } label: {
                            Image(
                                systemName: showRawSource
                                    ? (isHTMLPreview ? "globe" : (isSVGPreview ? "photo" : "doc.richtext"))
                                    : "chevron.left.forwardslash.chevron.right"
                            )
                        }
                        .accessibilityLabel(showRawSource ? "Rendered Preview" : "Raw Source")
                    }
                    if (preview?.kind == "code" && !isHTMLPreview && !isSVGPreview) || (isRenderableSourcePreview && showRawSource) {
                        Button {
                            wrapLines.toggle()
                        } label: {
                            Image(systemName: wrapLines ? "text.alignleft" : "arrow.left.and.right.text.vertical")
                        }
                        .accessibilityLabel(wrapLines ? "Disable Line Wrap" : "Wrap Lines")
                    }
                    if isVideoPreview && preview != nil {
                        Button {
                            Task {
                                await videoController.saveToPhotos(
                                    path: activeTarget.path,
                                    fileName: activeTarget.fileName,
                                    store: store
                                )
                            }
                        } label: {
                            if videoController.isSavingToPhotos {
                                ProgressView()
                                    .controlSize(.small)
                            } else {
                                Image(systemName: videoController.savedToPhotos ? "checkmark" : "square.and.arrow.down")
                                    .foregroundStyle(videoController.savedToPhotos ? SHColor.statusSuccess : SHColor.inkPrimary)
                            }
                        }
                        .disabled(videoController.isSavingToPhotos)
                        .accessibilityLabel("Save video to Photos")

                        Button {
                            Task { await downloadAndShareActiveFile() }
                        } label: {
                            if isDownloadingFile || (videoController.isDownloading && !videoController.isSavingToPhotos) {
                                ProgressView()
                                    .controlSize(.small)
                            } else {
                                Image(systemName: "square.and.arrow.up")
                            }
                        }
                        .disabled(isDownloadingFile || videoController.isDownloading)
                        .accessibilityLabel("Share or Save Video")
                    }
                    if (isPDFPreview || isHTMLPreview || isSVGPreview || isDirectoryPreview) && preview != nil {
                        Button {
                            Task { await downloadAndShareActiveFile() }
                        } label: {
                            if isDownloadingFile {
                                ProgressView()
                                    .controlSize(.small)
                            } else {
                                Image(systemName: "square.and.arrow.up")
                            }
                        }
                        .disabled(isDownloadingFile)
                        .accessibilityLabel(isDirectoryPreview ? "Zip & Share Folder" : "Share or Save File")
                    }

                    Menu {
                        if isVideoPreview {
                            Button {
                                Task {
                                    await videoController.saveToPhotos(
                                        path: activeTarget.path,
                                        fileName: activeTarget.fileName,
                                        store: store
                                    )
                                }
                            } label: {
                                Label("Save to Photos", systemImage: "square.and.arrow.down")
                            }
                            .disabled(videoController.isSavingToPhotos)
                        }
                        if (isHTMLPreview || isSVGPreview) && !showRawSource {
                            Button {
                                webReloadNonce += 1
                                Task { await loadActiveTarget() }
                            } label: {
                                Label("Reload Preview", systemImage: "arrow.clockwise")
                            }
                        }
                        if isDirectoryPreview {
                            Button {
                                Task { await downloadAndShareActiveFile() }
                            } label: {
                                Label(
                                    isDownloadingFile ? "Zipping Folder…" : "Zip & Share Folder",
                                    systemImage: "doc.zipper"
                                )
                            }
                            .disabled(isDownloadingFile)
                        } else if preview != nil {
                            Button {
                                Task { await downloadAndShareActiveFile() }
                            } label: {
                                Label("Download & Share", systemImage: "square.and.arrow.up")
                            }
                            .disabled(isDownloadingFile)
                        }
                        Button {
                            copyWithFeedback(activeTarget.path, label: "Path copied")
                        } label: {
                            Label("Copy Path", systemImage: "doc.on.doc")
                        }
                        if let content = sourceTextContent {
                            Button {
                                copyWithFeedback(content, label: "Contents copied")
                            } label: {
                                Label("Copy File Contents", systemImage: "doc.plaintext")
                            }
                        }
                        let parentPath = (activeTarget.path as NSString).deletingLastPathComponent
                        if !parentPath.isEmpty && parentPath != activeTarget.path {
                            Button {
                                navigateTo(FilePreviewTarget(path: parentPath))
                            } label: {
                                Label("Open Parent Folder", systemImage: "folder")
                            }
                        }
                    } label: {
                        Image(systemName: "ellipsis.circle")
                    }

                    Button("Done") { dismiss() }
                        .fontWeight(.semibold)
                }
            }
        }
        .onAppear {
            if navStack.isEmpty {
                navStack = [initialTarget]
            }
        }
        .task(id: activeTarget.id) {
            await loadActiveTarget()
        }
        .onDisappear {
            videoController.stop()
        }
        .fullScreenCover(item: $inlineLightboxPayload) { payload in
            if payload.isVideo {
                VideoLightboxView(store: store, payload: payload)
            } else {
                ImageLightboxView(payload: payload) { path in
                    await store.loadMediaData(path: path, forceRevalidate: true)
                }
            }
        }
        .sheet(isPresented: Binding(
            get: { shareFileURL != nil },
            set: { if !$0 { shareFileURL = nil } }
        )) {
            if let url = shareFileURL {
                SHFileShareSheet(url: url)
                    .ignoresSafeArea()
            }
        }
    }

    private var pathBreadcrumbBar: some View {
        Button {
            copyWithFeedback(activeTarget.path, label: "Path copied")
        } label: {
            HStack(spacing: 8) {
                Image(systemName: preview?.isDirectory == true
                    ? "folder.fill"
                    : (isHTMLPreview
                        ? "globe"
                        : (isSVGPreview
                            ? "photo"
                            : (isPDFPreview ? "doc.richtext" : (isVideoPreview ? "film" : "doc.text")))))
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(SHColor.inkMuted)
                Text(activeTarget.path)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(SHColor.inkSecondary)
                    .lineLimit(1)
                    .truncationMode(.head)
                Spacer(minLength: 6)
                if let copiedFeedback {
                    Text(copiedFeedback)
                        .font(SHTypography.micro.weight(.semibold))
                        .foregroundStyle(SHColor.statusSuccess)
                } else if let meta = metadataPill {
                    Text(meta)
                        .font(SHTypography.micro.monospacedDigit())
                        .foregroundStyle(SHColor.inkFaint)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(SHColor.surfaceBubble.opacity(0.65))
        }
        .buttonStyle(.plain)
    }

    private var metadataPill: String? {
        if let s = activeTarget.startLine {
            if let e = activeTarget.endLine, e > s {
                return "L\(s)–L\(e)"
            }
            return "L\(s)"
        }
        guard let preview else { return nil }
        if preview.isDirectory {
            return "\(preview.entries?.count ?? 0) items"
        }
        var parts: [String] = []
        if isPDFPreview && pdfPageCount > 0 {
            parts.append(pdfPageCount == 1 ? "1 page" : "\(pdfPageCount) pages")
        } else if let lc = preview.lineCount, lc > 0 {
            parts.append("\(lc) lines")
        }
        if preview.sizeBytes > 0 {
            parts.append(ByteCountFormatter.string(fromByteCount: Int64(preview.sizeBytes), countStyle: .file))
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    @ViewBuilder
    private var contentBody: some View {
        if isLoading {
            VStack(spacing: 12) {
                ProgressView()
                Text("Loading \(activeTarget.fileName)…")
                    .font(SHTypography.caption)
                    .foregroundStyle(SHColor.inkMuted)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let errorText = loadError ?? preview?.error {
            VStack(spacing: 12) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.system(size: 28))
                    .foregroundStyle(SHColor.statusWarning)
                Text("Couldn't preview file")
                    .font(SHTypography.label.weight(.semibold))
                    .foregroundStyle(SHColor.inkPrimary)
                Text(errorText)
                    .font(SHTypography.caption)
                    .foregroundStyle(SHColor.inkMuted)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 24)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let preview {
            switch preview.kind {
            case "directory":
                directoryView(preview.entries ?? [])
            case _ where isHTMLPreview && !showRawSource:
                webPreviewView(preview: preview, isSVG: false)
            case _ where isSVGPreview && !showRawSource:
                webPreviewView(preview: preview, isSVG: true)
            case "html", "svg":
                codePreviewView(
                    content: sourceTextContent ?? "",
                    highlightStart: activeTarget.startLine ?? preview.startLine,
                    highlightEnd: activeTarget.endLine ?? preview.endLine
                )
            case _ where isHTMLPreview || isSVGPreview:
                codePreviewView(
                    content: sourceTextContent ?? "",
                    highlightStart: activeTarget.startLine ?? preview.startLine,
                    highlightEnd: activeTarget.endLine ?? preview.endLine
                )
            case "image":
                imagePreviewView
            case "video":
                SHVideoPlayerSurface(
                    store: store,
                    path: preview.path,
                    fileName: preview.name,
                    sizeBytes: preview.sizeBytes,
                    controller: videoController,
                    onShare: {
                        Task { await downloadAndShareActiveFile() }
                    }
                )
            case _ where LightboxPayload.isVideoPath(activeTarget.path):
                SHVideoPlayerSurface(
                    store: store,
                    path: preview.path,
                    fileName: preview.name,
                    sizeBytes: preview.sizeBytes,
                    controller: videoController,
                    onShare: {
                        Task { await downloadAndShareActiveFile() }
                    }
                )
            case "pdf":
                pdfPreviewView(preview: preview)
            case _ where SHPDFPreviewSupport.isPDFPath(activeTarget.path):
                pdfPreviewView(preview: preview)
            case "markdown" where !showRawSource:
                ScrollView {
                    SHMarkdownView(text: preview.content ?? "", isUserBubble: false)
                        .environment(\.shMarkdownMedia, SHMarkdownMediaContext(
                            baseDirectory: (activeTarget.path as NSString).deletingLastPathComponent,
                            loadImageData: { [store] path, maxWidth in
                                await store.loadMediaData(path: path, maxWidth: maxWidth)
                            },
                            onOpenImage: { path, caption in
                                if SHWebPreviewSupport.isSVGPath(path) {
                                    navigateTo(FilePreviewTarget(path: path))
                                    return
                                }
                                let title = (caption?.isEmpty == false ? caption! : (path as NSString).lastPathComponent)
                                inlineLightboxPayload = LightboxPayload(title: title, dataUrl: nil, path: path)
                            },
                            loadEmbedHTML: { [store] path in
                                let data = try await store.downloadHostFile(path: path)
                                return String(decoding: data, as: UTF8.self)
                            },
                            onOpenEmbed: { path in
                                navigateTo(FilePreviewTarget(path: path))
                            }
                        ))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, SHLayout.screenPad)
                        .padding(.vertical, 14)
                }
            case "code", "markdown":
                codePreviewView(
                    content: preview.content ?? "",
                    highlightStart: activeTarget.startLine ?? preview.startLine,
                    highlightEnd: activeTarget.endLine ?? preview.endLine
                )
            default:
                VStack(spacing: 14) {
                    Image(systemName: activeTarget.fileName.lowercased().hasSuffix(".zip") ? "doc.zipper" : "doc.fill")
                        .font(.system(size: 34))
                        .foregroundStyle(SHColor.inkMuted)
                    Text(preview.name)
                        .font(SHTypography.label.weight(.semibold))
                        .foregroundStyle(SHColor.inkPrimary)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                    Text("Binary file (\(ByteCountFormatter.string(fromByteCount: Int64(preview.sizeBytes), countStyle: .file)))")
                        .font(SHTypography.caption)
                        .foregroundStyle(SHColor.inkMuted)
                    Button {
                        Task { await downloadAndShareActiveFile() }
                    } label: {
                        HStack(spacing: 8) {
                            if isDownloadingFile {
                                ProgressView()
                                    .controlSize(.small)
                                    .tint(SHColor.surfaceCanvas)
                            } else {
                                Image(systemName: "arrow.down.circle.fill")
                            }
                            Text(isDownloadingFile ? "Downloading…" : "Download & Share")
                                .font(SHTypography.label.weight(.semibold))
                        }
                        .foregroundStyle(SHColor.surfaceCanvas)
                        .padding(.horizontal, 20)
                        .padding(.vertical, 11)
                        .background(SHColor.porcelain, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isDownloadingFile)
                    if let downloadError {
                        Text(downloadError)
                            .font(SHTypography.caption)
                            .foregroundStyle(SHColor.statusDanger)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 24)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }

    private func codePreviewView(content: String, highlightStart: Int?, highlightEnd: Int?) -> some View {
        let doc = highlightedDoc ?? SHCodeSyntaxHighlighter.highlight(
            content: content,
            fileName: activeTarget.fileName
        )
        let lineCount = doc.lines.count
        let gutterWidth = FilePreviewLayoutMetrics.gutterWidth(lineCount: lineCount)
        let effectiveEnd = highlightEnd ?? highlightStart

        return GeometryReader { geo in
            let viewportWidth = max(1, geo.size.width)
            let rowWidth = wrapLines
                ? viewportWidth
                : FilePreviewLayoutMetrics.unwrappedContentWidth(
                    viewportWidth: viewportWidth,
                    gutterWidth: gutterWidth,
                    maxLineChars: doc.maxLineLength
                )
            let codeColumnWidth = max(1, rowWidth - gutterWidth - 9)

            ScrollViewReader { proxy in
                ScrollView(wrapLines ? [.vertical] : [.vertical, .horizontal]) {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(0..<lineCount, id: \.self) { idx in
                            let lineNum = idx + 1
                            let isHighlighted: Bool = {
                                guard let s = highlightStart, let e = effectiveEnd else { return false }
                                return lineNum >= s && lineNum <= e
                            }()
                            HStack(alignment: .top, spacing: 0) {
                                Text("\(lineNum)")
                                    .font(.system(size: 11.5, design: .monospaced))
                                    .foregroundStyle(isHighlighted ? SHColor.brandAntigravity : SHColor.inkFaint)
                                    .frame(width: gutterWidth, alignment: .trailing)
                                    .padding(.trailing, 8)
                                    .padding(.vertical, 1.5)

                                Rectangle()
                                    .fill(SHColor.lineHairline)
                                    .frame(width: 1)

                                Text(doc.attributedLine(at: idx))
                                    .font(.system(size: 12.5, design: .monospaced))
                                    .lineLimit(wrapLines ? nil : 1)
                                    .fixedSize(horizontal: !wrapLines, vertical: true)
                                    .padding(.leading, 10)
                                    .padding(.trailing, 16)
                                    .padding(.vertical, 1.5)
                                    .frame(width: codeColumnWidth, alignment: .leading)
                                    .textSelection(.enabled)
                            }
                            .frame(width: rowWidth, alignment: .leading)
                            .background(isHighlighted ? SHColor.brandAntigravity.opacity(0.16) : Color.clear)
                            .overlay(alignment: .leading) {
                                if isHighlighted {
                                    Rectangle()
                                        .fill(SHColor.brandAntigravity)
                                        .frame(width: 2.5)
                                }
                            }
                            .id(lineNum)
                        }
                    }
                    .frame(width: rowWidth, alignment: .leading)
                    .padding(.vertical, 10)
                }
                .scrollBounceBehavior(.basedOnSize)
                .background(SHColor.surfaceCode)
                .onAppear {
                    if let targetLine = highlightStart, targetLine > 1, targetLine <= lineCount {
                        DispatchQueue.main.async {
                            // Anchor X at leading (0) so 2D ScrollView never jumps horizontally
                            // into the middle of long lines when jumping to #L<n>.
                            proxy.scrollTo(targetLine, anchor: UnitPoint(x: 0, y: 0.5))
                        }
                    }
                }
            }
        }
    }

    private func directoryView(_ entries: [FilePreviewDirectoryEntry]) -> some View {
        List(entries) { entry in
            Button {
                navigateTo(FilePreviewTarget(path: entry.path))
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: entry.isDirectory
                        ? "folder.fill"
                        : (SHWebPreviewSupport.isHTMLPath(entry.path)
                            ? "globe"
                            : (SHWebPreviewSupport.isSVGPath(entry.path)
                                ? "photo"
                                : (LightboxPayload.isVideoPath(entry.path)
                                    ? "film"
                                    : (SHPDFPreviewSupport.isPDFPath(entry.path) ? "doc.richtext" : "doc.text")))))
                        .font(.system(size: 15))
                        .foregroundStyle(entry.isDirectory ? SHColor.brandAntigravity : SHColor.inkMuted)
                        .frame(width: 22)
                    Text(entry.name)
                        .font(SHTypography.body)
                        .foregroundStyle(SHColor.inkPrimary)
                        .lineLimit(1)
                    Spacer()
                    if let size = entry.sizeBytes, !entry.isDirectory {
                        Text(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file))
                            .font(SHTypography.micro.monospacedDigit())
                            .foregroundStyle(SHColor.inkFaint)
                    }
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(SHColor.inkFaint)
                }
            }
            .listRowBackground(SHColor.surfaceCanvas)
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
    }

    @ViewBuilder
    private var imagePreviewView: some View {
        if let imageData, let uiImage = UIImage(data: imageData) {
            SHZoomableImageView(image: uiImage)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color.black)
        } else {
            VStack(spacing: 10) {
                ProgressView()
                Text("Loading image…")
                    .font(SHTypography.caption)
                    .foregroundStyle(SHColor.inkMuted)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    @ViewBuilder
    private func pdfPreviewView(preview: FilePreviewData) -> some View {
        #if canImport(PDFKit) && canImport(UIKit)
        if let pdfDocument {
            ZStack(alignment: .bottom) {
                SHNativePDFView(
                    document: pdfDocument,
                    onPageChanged: { current, total in
                        pdfCurrentPage = current
                        pdfPageCount = total
                    }
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .ignoresSafeArea(edges: .bottom)

                if pdfPageCount > 1 {
                    Text("\(pdfCurrentPage) / \(pdfPageCount)")
                        .font(SHTypography.micro.weight(.semibold).monospacedDigit())
                        .foregroundStyle(SHColor.inkPrimary)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(.ultraThinMaterial, in: Capsule())
                        .overlay(
                            Capsule().stroke(SHColor.lineSubtle, lineWidth: 0.75)
                        )
                        .padding(.bottom, 14)
                        .allowsHitTesting(false)
                }
            }
        } else if let pdfLoadError {
            VStack(spacing: 14) {
                Image(systemName: "doc.richtext")
                    .font(.system(size: 34))
                    .foregroundStyle(SHColor.statusWarning)
                Text("Couldn't render PDF")
                    .font(SHTypography.label.weight(.semibold))
                    .foregroundStyle(SHColor.inkPrimary)
                Text(pdfLoadError)
                    .font(SHTypography.caption)
                    .foregroundStyle(SHColor.inkMuted)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 24)
                HStack(spacing: 10) {
                    Button {
                        Task { await loadPDFData(path: preview.path) }
                    } label: {
                        Text("Retry")
                            .font(SHTypography.label.weight(.semibold))
                            .foregroundStyle(SHColor.inkPrimary)
                            .padding(.horizontal, 18)
                            .padding(.vertical, 10)
                            .background(SHColor.surfaceBubble, in: Capsule())
                    }
                    .buttonStyle(.plain)

                    Button {
                        Task { await downloadAndShareActiveFile() }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "arrow.down.circle.fill")
                            Text("Download & Share")
                                .font(SHTypography.label.weight(.semibold))
                        }
                        .foregroundStyle(SHColor.surfaceCanvas)
                        .padding(.horizontal, 18)
                        .padding(.vertical, 10)
                        .background(SHColor.porcelain, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isDownloadingFile)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            VStack(spacing: 10) {
                ProgressView()
                Text("Loading PDF…")
                    .font(SHTypography.caption)
                    .foregroundStyle(SHColor.inkMuted)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        #else
        VStack(spacing: 10) {
            Text(preview.name)
                .font(SHTypography.label.weight(.semibold))
                .foregroundStyle(SHColor.inkPrimary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        #endif
    }

    private func loadPDFData(path: String) async {
        pdfData = nil
        #if canImport(PDFKit)
        pdfDocument = nil
        #endif
        pdfLoadError = nil
        pdfCurrentPage = 1
        pdfPageCount = 0
        do {
            let data = try await store.downloadHostFile(path: path)
            guard activeTarget.path == path || preview?.path == path else { return }
            #if canImport(PDFKit)
            guard let doc = PDFDocument(data: data), doc.pageCount > 0 else {
                pdfLoadError = "The file is not a valid PDF document."
                return
            }
            pdfDocument = doc
            pdfPageCount = doc.pageCount
            pdfCurrentPage = 1
            #endif
            pdfData = data
        } catch {
            guard activeTarget.path == path || preview?.path == path else { return }
            pdfLoadError = error.localizedDescription
        }
    }

    @ViewBuilder
    private func webPreviewView(preview: FilePreviewData, isSVG: Bool) -> some View {
        #if canImport(WebKit) && canImport(UIKit)
        if let webDocumentData {
            SHNativeWebView(
                documentData: webDocumentData,
                isSVG: isSVG,
                svgBackdrop: svgBackdrop,
                documentKey: "\(preview.path)|\(isSVG ? "svg" : "html")|\(svgBackdrop.rawValue)|\(webReloadNonce)|\(webDocumentData.count)"
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .ignoresSafeArea(edges: .bottom)
        } else if let webLoadError {
            VStack(spacing: 14) {
                Image(systemName: isSVG ? "photo" : "globe")
                    .font(.system(size: 34))
                    .foregroundStyle(SHColor.statusWarning)
                Text(isSVG ? "Couldn't render SVG" : "Couldn't render HTML")
                    .font(SHTypography.label.weight(.semibold))
                    .foregroundStyle(SHColor.inkPrimary)
                Text(webLoadError)
                    .font(SHTypography.caption)
                    .foregroundStyle(SHColor.inkMuted)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 24)
                HStack(spacing: 10) {
                    Button {
                        Task { await loadWebDocumentData(preview: preview) }
                    } label: {
                        Text("Retry")
                            .font(SHTypography.label.weight(.semibold))
                            .foregroundStyle(SHColor.inkPrimary)
                            .padding(.horizontal, 18)
                            .padding(.vertical, 10)
                            .background(SHColor.surfaceBubble, in: Capsule())
                    }
                    .buttonStyle(.plain)

                    if sourceTextContent != nil {
                        Button {
                            showRawSource = true
                        } label: {
                            Text("View Source")
                                .font(SHTypography.label.weight(.semibold))
                                .foregroundStyle(SHColor.surfaceCanvas)
                                .padding(.horizontal, 18)
                                .padding(.vertical, 10)
                                .background(SHColor.porcelain, in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            VStack(spacing: 10) {
                ProgressView()
                Text(isSVG ? "Loading SVG…" : "Loading HTML…")
                    .font(SHTypography.caption)
                    .foregroundStyle(SHColor.inkMuted)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        #else
        codePreviewView(
            content: sourceTextContent ?? "",
            highlightStart: activeTarget.startLine ?? preview.startLine,
            highlightEnd: activeTarget.endLine ?? preview.endLine
        )
        #endif
    }

    private func loadWebDocumentData(preview: FilePreviewData) async {
        webDocumentData = nil
        webLoadError = nil
        if let content = preview.content, !content.isEmpty {
            let utf8 = Data(content.utf8)
            // Reuse inline preview content immediately when the server sent the complete file.
            if preview.sizeBytes <= 0 || utf8.count >= preview.sizeBytes {
                webDocumentData = utf8
                return
            }
        }
        do {
            let data = try await store.downloadHostFile(path: preview.path)
            guard activeTarget.path == preview.path || self.preview?.path == preview.path else { return }
            guard !data.isEmpty else {
                webLoadError = "File is empty."
                return
            }
            webDocumentData = data
        } catch {
            guard activeTarget.path == preview.path || self.preview?.path == preview.path else { return }
            if let fallback = preview.content, !fallback.isEmpty {
                webDocumentData = Data(fallback.utf8)
            } else {
                webLoadError = error.localizedDescription
            }
        }
    }

    private func navigateTo(_ target: FilePreviewTarget) {
        showRawSource = target.startLine != nil
        navStack.append(target)
    }

    private func loadActiveTarget() async {
        videoController.stop()
        isLoading = true
        loadError = nil
        preview = nil
        highlightedDoc = nil
        imageData = nil
        pdfData = nil
        #if canImport(PDFKit)
        pdfDocument = nil
        #endif
        pdfLoadError = nil
        pdfCurrentPage = 1
        pdfPageCount = 0
        webDocumentData = nil
        webLoadError = nil
        downloadError = nil
        let target = activeTarget
        showRawSource = target.startLine != nil
        do {
            let result = try await store.fetchFilePreview(
                path: target.path,
                startLine: target.startLine,
                endLine: target.endLine
            )
            let isHTML = result.kind == "html" || SHWebPreviewSupport.isHTMLPath(target.path)
            let isSVG = result.kind == "svg" || SHWebPreviewSupport.isSVGPath(target.path)
            if (result.kind == "code" || result.kind == "markdown" || isHTML || isSVG),
               let content = result.content {
                let fileName = target.fileName
                highlightedDoc = await Task.detached(priority: .userInitiated) {
                    SHCodeSyntaxHighlighter.highlight(
                        content: content,
                        fileName: fileName
                    )
                }.value
            }
            preview = result
            isLoading = false
            if isHTML || isSVG {
                await loadWebDocumentData(preview: result)
            } else if result.kind == "image" {
                imageData = await store.loadMediaData(path: result.path, forceRevalidate: true)
            } else if result.kind == "video" || LightboxPayload.isVideoPath(target.path) {
                videoController.load(
                    path: result.path,
                    fileName: result.name,
                    store: store,
                    autoPlay: true
                )
            } else if result.kind == "pdf" || SHPDFPreviewSupport.isPDFPath(target.path) {
                await loadPDFData(path: result.path)
            }
        } catch {
            loadError = error.localizedDescription
            isLoading = false
        }
    }

    private func copyWithFeedback(_ value: String, label: String) {
        UIPasteboard.general.string = value
        copiedFeedback = label
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(1.5))
            if copiedFeedback == label { copiedFeedback = nil }
        }
    }

    private func downloadAndShareActiveFile() async {
        guard !isDownloadingFile else { return }
        isDownloadingFile = true
        downloadError = nil
        defer { isDownloadingFile = false }
        let target = activeTarget
        do {
            if isVideoPreview {
                let outURL = try await videoController.ensureLocalFile(
                    path: preview?.path ?? target.path,
                    fileName: preview?.name ?? target.fileName,
                    store: store
                )
                shareFileURL = outURL
                return
            }
            let data: Data
            if isPDFPreview, let existingPDF = pdfData {
                data = existingPDF
            } else if (isHTMLPreview || isSVGPreview), let existingWeb = webDocumentData {
                data = existingWeb
            } else {
                do {
                    data = try await store.downloadHostFile(path: target.path)
                } catch {
                    if preview?.kind == "image", let existingImage = imageData {
                        data = existingImage
                    } else {
                        throw error
                    }
                }
            }
            let dir = FileManager.default.temporaryDirectory
                .appendingPathComponent("sh-downloads", isDirectory: true)
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let safeName = SHFileShareSupport.downloadFileName(
                targetName: preview?.name ?? target.fileName,
                isDirectory: isDirectoryPreview
            )
            let outURL = dir.appendingPathComponent(safeName)
            try data.write(to: outURL, options: .atomic)
            shareFileURL = outURL
        } catch {
            downloadError = error.localizedDescription
        }
    }
}

enum SHFileShareSupport {
    nonisolated static func downloadFileName(targetName: String, isDirectory: Bool) -> String {
        let trimmed = targetName.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleaned = trimmed
            .trimmingCharacters(in: CharacterSet(charactersIn: "/\\"))
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "\\", with: "_")
        if isDirectory {
            let base = cleaned.isEmpty || cleaned == "." || cleaned == ".." ? "folder" : cleaned
            return base.lowercased().hasSuffix(".zip") ? base : "\(base).zip"
        }
        return cleaned.isEmpty ? "download" : cleaned
    }
}

enum SHPDFPreviewSupport {
    nonisolated static func isPDFPath(_ path: String?) -> Bool {
        guard let raw = path?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return false
        }
        let withoutQuery = raw.split(separator: "?", maxSplits: 1).first.map(String.init) ?? raw
        let withoutHash = withoutQuery.split(separator: "#", maxSplits: 1).first.map(String.init) ?? withoutQuery
        return withoutHash.lowercased().hasSuffix(".pdf")
    }
}

enum SHSVGBackdrop: String, CaseIterable, Identifiable, Sendable {
    case light
    case grid
    case dark

    var id: String { rawValue }

    var label: String {
        switch self {
        case .light: return "Light Canvas"
        case .grid: return "Checkerboard"
        case .dark: return "Dark Canvas"
        }
    }

    var iconName: String {
        switch self {
        case .light: return "sun.max"
        case .grid: return "checkerboard.rectangle"
        case .dark: return "moon"
        }
    }
}

enum SHWebPreviewSupport {
    nonisolated private static func normalizedPath(_ path: String?) -> String? {
        guard let raw = path?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        let withoutQuery = raw.split(separator: "?", maxSplits: 1).first.map(String.init) ?? raw
        let withoutHash = withoutQuery.split(separator: "#", maxSplits: 1).first.map(String.init) ?? withoutQuery
        return withoutHash.lowercased()
    }

    nonisolated static func isHTMLPath(_ path: String?) -> Bool {
        guard let p = normalizedPath(path) else { return false }
        return p.hasSuffix(".html") || p.hasSuffix(".htm")
    }

    nonisolated static func isSVGPath(_ path: String?) -> Bool {
        guard let p = normalizedPath(path) else { return false }
        return p.hasSuffix(".svg")
    }

    /// Builds a self-contained, pinch-zoomable HTML stage that renders raw SVG bytes via
    /// a `data:image/svg+xml;base64,...` `<img>` (isolating untrusted SVG scripts while keeping
    /// WebKit's crisp vector re-rasterization on pinch-zoom).
    nonisolated static func svgCanvasHTML(svgData: Data, backdrop: SHSVGBackdrop) -> String {
        let base64 = svgData.base64EncodedString()
        let bgCSS: String
        switch backdrop {
        case .light:
            bgCSS = "background: #ffffff;"
        case .dark:
            bgCSS = "background: #121318;"
        case .grid:
            bgCSS = """
            background-color: #e5e7eb;
            background-image:
              linear-gradient(45deg, #cbd5e1 25%, transparent 25%),
              linear-gradient(-45deg, #cbd5e1 25%, transparent 25%),
              linear-gradient(45deg, transparent 75%, #cbd5e1 75%),
              linear-gradient(-45deg, transparent 75%, #cbd5e1 75%);
            background-size: 16px 16px;
            background-position: 0 0, 0 8px, 8px -8px, -8px 0px;
            """
        }
        return """
        <!doctype html>
        <html>
        <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=10.0, user-scalable=yes" />
        <style>
          html, body {
            margin: 0;
            padding: 0;
            width: 100%;
            min-height: 100vh;
            \(bgCSS)
            display: flex;
            align-items: center;
            justify-content: center;
            box-sizing: border-box;
          }
          body {
            padding: 12px;
          }
          #sh-svg {
            display: block;
            max-width: 100%;
            height: auto;
            margin: auto;
          }
        </style>
        </head>
        <body>
          <img id="sh-svg" src="data:image/svg+xml;base64,\(base64)" alt="SVG Preview" onload="if (this.naturalWidth === 0) { this.style.width = '100%'; }" />
        </body>
        </html>
        """
    }
}

#if canImport(WebKit) && canImport(UIKit)
private struct SHNativeWebView: UIViewRepresentable {
    let documentData: Data
    let isSVG: Bool
    let svgBackdrop: SHSVGBackdrop
    let documentKey: String

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = false
        webView.scrollView.bouncesZoom = true
        webView.scrollView.maximumZoomScale = 8.0
        webView.isOpaque = true
        webView.backgroundColor = isSVG && svgBackdrop == .dark
            ? UIColor(red: 18/255, green: 19/255, blue: 24/255, alpha: 1)
            : .white
        webView.scrollView.backgroundColor = webView.backgroundColor
        context.coordinator.loadIfNeeded(
            webView: webView,
            documentData: documentData,
            isSVG: isSVG,
            svgBackdrop: svgBackdrop,
            documentKey: documentKey
        )
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        uiView.backgroundColor = isSVG && svgBackdrop == .dark
            ? UIColor(red: 18/255, green: 19/255, blue: 24/255, alpha: 1)
            : .white
        uiView.scrollView.backgroundColor = uiView.backgroundColor
        context.coordinator.loadIfNeeded(
            webView: uiView,
            documentData: documentData,
            isSVG: isSVG,
            svgBackdrop: svgBackdrop,
            documentKey: documentKey
        )
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        private var lastRenderedKey: String = ""

        func loadIfNeeded(
            webView: WKWebView,
            documentData: Data,
            isSVG: Bool,
            svgBackdrop: SHSVGBackdrop,
            documentKey: String
        ) {
            guard lastRenderedKey != documentKey else { return }
            lastRenderedKey = documentKey
            if isSVG {
                let html = SHWebPreviewSupport.svgCanvasHTML(svgData: documentData, backdrop: svgBackdrop)
                webView.loadHTMLString(html, baseURL: nil)
            } else {
                webView.load(
                    documentData,
                    mimeType: "text/html",
                    characterEncodingName: "utf-8",
                    baseURL: URL(string: "https://localhost/")!
                )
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

#if canImport(PDFKit) && canImport(UIKit)
private struct SHNativePDFView: UIViewRepresentable {
    let document: PDFDocument
    let onPageChanged: (Int, Int) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onPageChanged: onPageChanged)
    }

    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        view.usePageViewController(false)
        view.pageShadowsEnabled = true
        view.backgroundColor = UIColor(SHColor.surfaceCanvas)
        view.document = document
        context.coordinator.attach(to: view)
        return view
    }

    func updateUIView(_ uiView: PDFView, context: Context) {
        context.coordinator.onPageChanged = onPageChanged
        if uiView.document !== document {
            uiView.document = document
            context.coordinator.reportPage(for: uiView)
        }
    }

    static func dismantleUIView(_ uiView: PDFView, coordinator: Coordinator) {
        coordinator.detach()
    }

    @MainActor
    final class Coordinator: NSObject {
        var onPageChanged: (Int, Int) -> Void
        private var observer: NSObjectProtocol?

        init(onPageChanged: @escaping (Int, Int) -> Void) {
            self.onPageChanged = onPageChanged
        }

        func attach(to pdfView: PDFView) {
            detach()
            observer = NotificationCenter.default.addObserver(
                forName: .PDFViewPageChanged,
                object: pdfView,
                queue: .main
            ) { [weak self, weak pdfView] _ in
                MainActor.assumeIsolated {
                    guard let self, let pdfView else { return }
                    self.reportPage(for: pdfView)
                }
            }
            DispatchQueue.main.async { [weak self, weak pdfView] in
                guard let self, let pdfView else { return }
                self.reportPage(for: pdfView)
            }
        }

        func detach() {
            if let observer {
                NotificationCenter.default.removeObserver(observer)
                self.observer = nil
            }
        }

        func reportPage(for pdfView: PDFView) {
            guard let doc = pdfView.document else { return }
            let total = doc.pageCount
            let idx: Int
            if let current = pdfView.currentPage {
                idx = doc.index(for: current) + 1
            } else {
                idx = 1
            }
            onPageChanged(max(1, idx), max(0, total))
        }
    }
}
#endif

#if canImport(UIKit)
private struct SHFileShareSheet: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}
#endif

/// Deterministic layout sizing for `FilePreviewSheet` so 2D unwrapped scrolling stays flush-left
/// and strictly bounded to the widest line in the file instead of drifting horizontally as rows load.
enum FilePreviewLayoutMetrics {
    static let monospacedCharWidth: CGFloat = {
        #if canImport(UIKit)
        let font = UIFont.monospacedSystemFont(ofSize: 12.5, weight: .regular)
        return ("M" as NSString).size(withAttributes: [.font: font]).width
        #else
        return 7.6
        #endif
    }()

    static func gutterWidth(lineCount: Int) -> CGFloat {
        let digits = max(3, String(max(1, lineCount)).count)
        return ceil(CGFloat(digits) * 7.4) + 12
    }

    static func unwrappedContentWidth(
        viewportWidth: CGFloat,
        gutterWidth: CGFloat,
        maxLineChars: Int,
        charWidth: CGFloat = monospacedCharWidth
    ) -> CGFloat {
        // Gutter + 8pt trailing padding + 1pt divider + 10pt code leading + code + 20pt trailing room
        let codeWidth = ceil(CGFloat(max(0, maxLineChars)) * charWidth) + 30
        let total = gutterWidth + 8 + 1 + codeWidth
        return max(viewportWidth, total)
    }
}
