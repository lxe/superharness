import BackgroundTasks
import CryptoKit
import Foundation
import UserNotifications
#if canImport(UIKit)
import UIKit
#endif

/// Manages APNs registration, Cloudflare Push Relay sync, notification tap deep-linking,
/// and periodic BGAppRefreshTask background updates.
@MainActor
public final class PushNotificationCoordinator: NSObject {
    public static let shared = PushNotificationCoordinator()
    #if canImport(UIKit)
    /// Non-isolated Objective-C delegate proxy assigned to `UNUserNotificationCenter.current().delegate`.
    /// Using the completion-handler selectors (rather than Swift's `async` bridged shims) guarantees
    /// Apple's `completionHandler` always executes on the main thread and avoids Swift 6's ObjC-async
    /// background-executor crash when tapping a notification.
    public nonisolated static let notificationDelegate = NotificationCenterDelegateProxy()
    #endif
    public static let defaultRelayURL = "https://super-harness-push.lxe-sh.workers.dev"
    public static let bgRefreshTaskId = "com.lxe.superharness.refresh"

    public weak var store: AppStore?
    public private(set) var lastDeviceTokenHex: String?
    public private(set) var lastRegistrationStatus: String = "Not registered"

    private var hasRegisteredBGTask = false
    private var lastAppliedBadgeCount: Int?
    private var pendingNotificationSessionId: String?

    public nonisolated static func extractSessionId(
        userInfo: [AnyHashable: Any],
        threadIdentifier: String
    ) -> String? {
        let explicitId = (userInfo["sessionId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let explicitId, !explicitId.isEmpty {
            return explicitId
        }
        let threadId = threadIdentifier.trimmingCharacters(in: .whitespacesAndNewlines)
        if !threadId.isEmpty && threadId != "super-harness" {
            return threadId
        }
        return nil
    }

    /// Suppresses foreground banner/sound/badge when the user is already actively viewing that
    /// exact thread in the foreground app; otherwise presents notifications normally.
    public nonisolated static func foregroundPresentationOptions(
        incomingSessionId: String?,
        activeForegroundSessionId: String?,
        isAppActive: Bool
    ) -> UNNotificationPresentationOptions {
        if isAppActive,
           let incoming = incomingSessionId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !incoming.isEmpty,
           let active = activeForegroundSessionId?.trimmingCharacters(in: .whitespacesAndNewlines),
           incoming == active
        {
            return []
        }
        return [.banner, .sound, .badge]
    }

    public func configure(store: AppStore) {
        self.store = store
        #if canImport(UIKit)
        UNUserNotificationCenter.current().delegate = Self.notificationDelegate
        #endif
        registerBackgroundRefreshIfNeeded()
        setAppIconBadge(store.effectiveAppIconBadgeCount)
        if let pending = pendingNotificationSessionId {
            pendingNotificationSessionId = nil
            store.openSessionFromNotification(pending)
        }
    }

    public func handleNotificationTap(sessionId: String) {
        let trimmed = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if let store {
            pendingNotificationSessionId = nil
            store.openSessionFromNotification(trimmed)
        } else {
            pendingNotificationSessionId = trimmed
        }
    }

    public func setAppIconBadge(_ count: Int) {
        let clamped = max(0, count)
        if lastAppliedBadgeCount == clamped { return }
        lastAppliedBadgeCount = clamped
        guard ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else { return }
        #if canImport(UIKit)
        let center = UNUserNotificationCenter.current()
        Task {
            try? await center.setBadgeCount(clamped)
        }
        #endif
    }

    public func requestAuthorizationAndRegister() async -> Bool {
        let center = UNUserNotificationCenter.current()
        let granted = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        #if canImport(UIKit)
        if granted {
            UIApplication.shared.registerForRemoteNotifications()
        }
        #endif
        return granted
    }

    public func handleDeviceToken(_ tokenData: Data) {
        let hexToken = tokenData.map { String(format: "%02x", $0) }.joined()
        lastDeviceTokenHex = hexToken
        Task {
            await syncTokenWithRelayAndHost(deviceTokenHex: hexToken)
        }
    }

    public func syncCurrentTokenIfAvailable() {
        guard let token = lastDeviceTokenHex else { return }
        Task {
            await syncTokenWithRelayAndHost(deviceTokenHex: token)
        }
    }

    public func scheduleBackgroundRefresh() {
        let req = BGAppRefreshTaskRequest(identifier: Self.bgRefreshTaskId)
        req.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(req)
    }

    private func registerBackgroundRefreshIfNeeded() {
        guard !hasRegisteredBGTask else { return }
        hasRegisteredBGTask = true
        BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.bgRefreshTaskId, using: nil) { task in
            guard let refreshTask = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            Task { @MainActor in
                PushNotificationCoordinator.shared.scheduleBackgroundRefresh()
                guard let store = PushNotificationCoordinator.shared.store else {
                    refreshTask.setTaskCompleted(success: false)
                    return
                }
                let bgWork = Task { @MainActor in
                    await store.refresh()
                    refreshTask.setTaskCompleted(success: true)
                }
                refreshTask.expirationHandler = {
                    bgWork.cancel()
                    refreshTask.setTaskCompleted(success: false)
                }
            }
        }
    }

    public static func deriveRelayCredentials(mobileToken: String) -> (rid: String, keyData: Data) {
        let keyHash = SHA256.hash(data: Data("super-harness-push-key:\(mobileToken)".utf8))
        let keyData = Data(keyHash)
        let ridHash = SHA256.hash(data: keyData)
        let rid = ridHash.map { String(format: "%02x", $0) }.joined().prefix(32)
        return (String(rid), keyData)
    }

    private static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private func syncTokenWithRelayAndHost(deviceTokenHex: String) async {
        guard let store else { return }
        let token = store.bearerToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !token.isEmpty, store.connectionMode == .live else { return }

        let (rid, keyData) = Self.deriveRelayCredentials(mobileToken: token)
        let relayBase = store.pushRelayURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? Self.defaultRelayURL
            : store.pushRelayURL.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))

        #if DEBUG
        let apnsEnv = "sandbox"
        #else
        let apnsEnv = "production"
        #endif

        let path = "/v1/devices/\(rid)"
        guard let url = URL(string: "\(relayBase)\(path)") else { return }
        let payload: [String: Any] = [
            "key": Self.base64URL(keyData),
            "device": deviceTokenHex,
            "env": apnsEnv,
        ]
        guard let body = try? JSONSerialization.data(withJSONObject: payload) else { return }

        let ts = Int(Date().timeIntervalSince1970)
        let nonce = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        let bodyHash = SHA256.hash(data: body).map { String(format: "%02x", $0) }.joined()
        let signMsg = "PUT\n\(path)\n\(ts)\n\(nonce)\n\(bodyHash)"
        let mac = HMAC<SHA256>.authenticationCode(for: Data(signMsg.utf8), using: SymmetricKey(data: keyData))
        let sigHex = mac.map { String(format: "%02x", $0) }.joined()

        var req = URLRequest(url: url)
        req.httpMethod = "PUT"
        req.httpBody = body
        req.timeoutInterval = 12
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(String(ts), forHTTPHeaderField: "x-sh-time")
        req.setValue(nonce, forHTTPHeaderField: "x-sh-nonce")
        req.setValue(sigHex, forHTTPHeaderField: "x-sh-sig")

        do {
            let (_, resp) = try await URLSession.shared.data(for: req)
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            if (200..<300).contains(code) {
                lastRegistrationStatus = "Connected to Push Relay"
            } else {
                lastRegistrationStatus = "Relay HTTP \(code)"
            }
        } catch {
            lastRegistrationStatus = "Relay offline"
        }

        // Always notify the desktop host of our rid + relayUrl so it can push on completions/questions.
        await store.registerPushDeviceOnHost(
            rid: rid,
            relayUrl: relayBase,
            enabled: store.pushNotificationsEnabled,
            badgeEnabled: store.appIconBadgeEnabled,
            liveActivitiesEnabled: store.liveActivitiesEnabled
        )
    }

    /// Resolves the active machine's bearer token and relay URL even during a headless background
    /// launch (e.g. an APNs push-to-start Live Activity wakeup before the SwiftUI scene attaches).
    private func resolveActiveRelayAuth() -> (token: String, relayBase: String)? {
        if let store {
            let token = store.bearerToken.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !token.isEmpty, store.connectionMode == .live else { return nil }
            let rawRelay = store.pushRelayURL.trimmingCharacters(in: .whitespacesAndNewlines)
            let relayBase = rawRelay.isEmpty
                ? Self.defaultRelayURL
                : rawRelay.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            return (token, relayBase)
        }
        let defaults = UserDefaults.standard
        if defaults.string(forKey: "sh.connectionMode") == "demo" { return nil }
        let keychain = KeychainStore()
        var token = ""
        let machines = PairedMachines.decode(defaults.data(forKey: "sh.machines"))
        let activeId = defaults.string(forKey: "sh.activeMachineId") ?? ""
        if let active = machines.first(where: { $0.id == activeId }) ?? machines.first,
           let machineToken = keychain.loadToken(for: active.tokenAccount)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !machineToken.isEmpty {
            token = machineToken
        } else if let legacy = keychain.loadToken(for: "desktop-control-server")?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !legacy.isEmpty {
            token = legacy
        }
        guard !token.isEmpty else { return nil }
        let savedRelay = (defaults.string(forKey: "sh.pushRelayURL") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let relayBase = (savedRelay.isEmpty || savedRelay == "https://super-harness-push.lxe.workers.dev")
            ? Self.defaultRelayURL
            : savedRelay.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return (token, relayBase)
    }

    /// Uploads or clears ActivityKit push-to-start / per-activity update tokens on the
    /// Cloudflare Push Relay using the exact same HMAC credentials as APNs alerts.
    public func uploadLiveActivityTokens(
        laStartToken: String? = nil,
        laUpdateToken: String? = nil,
        laActivityId: String? = nil,
        laClearActivityId: String? = nil,
        laClearAll: Bool = false
    ) async {
        guard let auth = resolveActiveRelayAuth() else { return }
        let (rid, keyData) = Self.deriveRelayCredentials(mobileToken: auth.token)
        let relayBase = auth.relayBase

        #if DEBUG
        let apnsEnv = "sandbox"
        #else
        let apnsEnv = "production"
        #endif

        var payload: [String: Any] = [
            "key": Self.base64URL(keyData),
            "env": apnsEnv,
        ]
        if let laStartToken, !laStartToken.isEmpty {
            payload["laStartToken"] = laStartToken
        }
        if let laUpdateToken, !laUpdateToken.isEmpty {
            payload["laUpdateToken"] = laUpdateToken
            if let laActivityId, !laActivityId.isEmpty {
                payload["laActivityId"] = laActivityId
            }
        }
        if let laClearActivityId, !laClearActivityId.isEmpty {
            payload["laClearActivityId"] = laClearActivityId
        }
        if laClearAll {
            payload["laClearAll"] = true
        }
        guard payload.count > 2 else { return }

        let path = "/v1/devices/\(rid)"
        guard let url = URL(string: "\(relayBase)\(path)"),
              let body = try? JSONSerialization.data(withJSONObject: payload) else { return }

        let ts = Int(Date().timeIntervalSince1970)
        let nonce = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        let bodyHash = SHA256.hash(data: body).map { String(format: "%02x", $0) }.joined()
        let signMsg = "PUT\n\(path)\n\(ts)\n\(nonce)\n\(bodyHash)"
        let mac = HMAC<SHA256>.authenticationCode(for: Data(signMsg.utf8), using: SymmetricKey(data: keyData))
        let sigHex = mac.map { String(format: "%02x", $0) }.joined()

        var req = URLRequest(url: url)
        req.httpMethod = "PUT"
        req.httpBody = body
        req.timeoutInterval = 12
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(String(ts), forHTTPHeaderField: "x-sh-time")
        req.setValue(nonce, forHTTPHeaderField: "x-sh-nonce")
        req.setValue(sigHex, forHTTPHeaderField: "x-sh-sig")

        _ = try? await URLSession.shared.data(for: req)
    }

    /// Ensures the paired desktop host has our `rid` + `liveActivitiesEnabled` flag even if
    /// standard APNs Push Alerts are turned off or haven't emitted a device token yet.
    public func syncLiveActivitiesPreferenceOnHost() async {
        guard let store else { return }
        let token = store.bearerToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !token.isEmpty, store.connectionMode == .live else { return }
        let (rid, _) = Self.deriveRelayCredentials(mobileToken: token)
        let relayBase = store.pushRelayURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? Self.defaultRelayURL
            : store.pushRelayURL.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        await store.registerPushDeviceOnHost(
            rid: rid,
            relayUrl: relayBase,
            enabled: store.pushNotificationsEnabled,
            badgeEnabled: store.appIconBadgeEnabled,
            liveActivitiesEnabled: store.liveActivitiesEnabled
        )
    }
}

#if canImport(UIKit)
private struct UncheckedSendableClosure<T>: @unchecked Sendable {
    let call: T
}

public final class NotificationCenterDelegateProxy: NSObject, UNUserNotificationCenterDelegate, Sendable {
    public func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let content = notification.request.content
        let sessionId = PushNotificationCoordinator.extractSessionId(
            userInfo: content.userInfo,
            threadIdentifier: content.threadIdentifier
        )
        let box = UncheckedSendableClosure(call: completionHandler)
        let deliver: @MainActor () -> Void = {
            let isAppActive = UIApplication.shared.applicationState == .active
            let options = PushNotificationCoordinator.foregroundPresentationOptions(
                incomingSessionId: sessionId,
                activeForegroundSessionId: PushNotificationCoordinator.shared.store?.activeForegroundSessionId,
                isAppActive: isAppActive
            )
            box.call(options)
        }
        if Thread.isMainThread {
            MainActor.assumeIsolated {
                deliver()
            }
        } else {
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    deliver()
                }
            }
        }
    }

    public func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let content = response.notification.request.content
        let sessionId = PushNotificationCoordinator.extractSessionId(
            userInfo: content.userInfo,
            threadIdentifier: content.threadIdentifier
        )
        let box = UncheckedSendableClosure(call: completionHandler)
        if Thread.isMainThread {
            MainActor.assumeIsolated {
                if let sessionId {
                    PushNotificationCoordinator.shared.handleNotificationTap(sessionId: sessionId)
                }
                box.call()
            }
        } else {
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    if let sessionId {
                        PushNotificationCoordinator.shared.handleNotificationTap(sessionId: sessionId)
                    }
                    box.call()
                }
            }
        }
    }
}

public final class SuperHarnessAppDelegate: NSObject, UIApplicationDelegate {
    public func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        // Assign the notification center delegate before launch completes so iOS delivers
        // cold-launch notification taps to `userNotificationCenter(_:didReceive:withCompletionHandler:)`.
        UNUserNotificationCenter.current().delegate = PushNotificationCoordinator.notificationDelegate
        // Begin observing ActivityKit push-to-start and per-activity update tokens immediately,
        // even on silent background launches triggered by an APNs Live Activity push-to-start.
        LiveActivityManager.shared.startEarlyObserversIfNeeded()
        return true
    }
    public func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        Task { @MainActor in
            PushNotificationCoordinator.shared.handleDeviceToken(deviceToken)
        }
    }

    public func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        // Simulator or unsigned builds may not support APNs; fail silently.
    }

    public func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        Task { @MainActor in
            if let store = PushNotificationCoordinator.shared.store {
                await store.refresh()
                store.syncAppIconBadge()
                completionHandler(.newData)
            } else {
                completionHandler(.noData)
            }
        }
    }
}
#endif
