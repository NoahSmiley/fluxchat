import UIKit
import UserNotifications

/// What the system tells the app about notifications: this phone's device token, the pushes the
/// app hears itself, and what is done with a notification (PushCenter). Everything here runs on the
/// main actor: UIKit takes a notification's answer back on the main thread only.
final class AppDelegate: NSObject, UIApplicationDelegate, @preconcurrency UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        // Set before launch ends, so a tap or an action that started the app reaches it.
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.setNotificationCategories(PushCenter.categories)
        return true
    }

    /// Portrait, except while a stream fills the screen (Screens/Room/RoomOverlays.swift).
    func application(_ application: UIApplication, supportedInterfaceOrientationsFor window: UIWindow?) -> UIInterfaceOrientationMask {
        MainActor.assumeIsolated { OrientationLock.mask }
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        PushCenter.shared.received(deviceToken: deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        // No push entitlement (a build signed with the team's wildcard profile), or no network:
        // this phone gets no pushes until the next registration works.
    }

    /// A read on another device (`content-available` wakes the app for it), or a push on screen.
    func application(_ application: UIApplication,
                     didReceiveRemoteNotification userInfo: [AnyHashable: Any]) async -> UIBackgroundFetchResult {
        let info = NotificationInfo(userInfo: userInfo)
        await PushCenter.shared.received(info)
        return .noData
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        PushCenter.shared.presentation(for: NotificationInfo(notification.request.content, delivered: notification.date))
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = NotificationInfo(response.notification.request.content, delivered: response.notification.date)
        let text = (response as? UNTextInputNotificationResponse)?.userText
        await PushCenter.shared.respond(response.actionIdentifier, text: text, to: info)
    }
}
