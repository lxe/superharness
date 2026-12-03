import SwiftUI

@main
struct SuperHarnessApp: App {
    #if canImport(UIKit)
    @UIApplicationDelegateAdaptor(SuperHarnessAppDelegate.self) private var appDelegate
    #endif
    @State private var store = AppStore()
    @Environment(\.scenePhase) private var scenePhase

    private func requestPushIfPaired() async {
        guard (store.pushNotificationsEnabled || store.appIconBadgeEnabled), store.canReceivePushes else { return }
        _ = await PushNotificationCoordinator.shared.requestAuthorizationAndRegister()
    }

    var body: some Scene {
        WindowGroup {
            RootView(store: store)
                .preferredColorScheme(.dark)
                .tint(SHColor.accentPrimary)
                .task {
                    // Launch network bootstrap immediately so TLS + 1-RTT sync overlap with
                    // push/LiveActivity/PhotoKit setup instead of waiting behind them.
                    async let bootstrapTask: Void = store.bootstrap()
                    PushNotificationCoordinator.shared.configure(store: store)
                    LiveActivityManager.shared.configure(store: store)
                    SHRecentPhotosLoader.shared.refreshInBackgroundIfAuthorized()
                    await bootstrapTask
                    store.syncAppIconBadge()
                    store.handleAppBecameActiveForLiveActivity()
                    LiveActivityManager.shared.syncTokensToRelayIfNeeded()
                    await requestPushIfPaired()
                }
                // Notifications come from the paired desktop, so the permission prompt waits
                // until there is one: not on the pairing screen, and not in the demo.
                .onChange(of: store.canReceivePushes) { _, _ in
                    LiveActivityManager.shared.syncTokensToRelayIfNeeded()
                    Task { await requestPushIfPaired() }
                }
                .onChange(of: store.activeMachineId) { _, _ in
                    LiveActivityManager.shared.syncTokensToRelayIfNeeded()
                }
                .onChange(of: scenePhase) { _, newPhase in
                    if newPhase == .active || newPhase == .background {
                        store.syncAppIconBadge()
                    }
                    if newPhase == .active {
                        store.handleAppBecameActiveForLiveActivity()
                        SHRecentPhotosLoader.shared.refreshInBackgroundIfAuthorized()
                    }
                    if newPhase == .background {
                        PushNotificationCoordinator.shared.scheduleBackgroundRefresh()
                    }
                }
                .onOpenURL { url in
                    guard let target = SuperHarnessDeepLink.parse(url) else { return }
                    switch target {
                    case .session(let sessionId):
                        store.openSessionFromNotification(sessionId)
                    case .sessions:
                        store.clearDetailRoute()
                    }
                }
        }
    }
}
