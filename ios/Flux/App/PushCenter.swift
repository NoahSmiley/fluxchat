import FluxChat
import FluxProtocol
import Intents
import Observation
import UIKit
import UserNotifications

/// The phone's side of push notifications (crates/server/src/push, docs/ARCHITECTURE.md). It asks
/// once whether Flux may notify, registers this phone with the server for the signed-in session,
/// sets the badge to the server's count when the app leaves the screen, takes back notifications
/// once their channel is read (here, or on another device: a read push wakes the app), and acts on
/// a tap, Reply or Mark as read.
@MainActor
@Observable
final class PushCenter {
    static let shared = PushCenter()

    /// The channel a tapped notification opens, until the channel list has opened it.
    var requested: String?
    /// Conversations tapped notifications were DMs in: `requested` opens them as DMs.
    @ObservationIgnored private(set) var dmIds: Set<String> = []
    /// Names a notification gave for its place: a thread's, which the channel list doesn't have.
    @ObservationIgnored private(set) var placeNames: [String: String] = [:]
    @ObservationIgnored private weak var session: Session?
    /// This phone's APNs token (hex), once the system has given it.
    @ObservationIgnored private var deviceToken: String?
    /// The token the server has for this session.
    @ObservationIgnored private var registeredToken: String? {
        didSet { isRegistered = registeredToken != nil }
    }
    /// The server has this phone for this session: pushes reach it from now on. (A new phone, or
    /// a new simulator, can take several seconds to be given its token.)
    private(set) var isRegistered = false

    /// A channel's notifications offer Reply and Mark as read; a DM's only Mark as read: a DM is
    /// sealed with the phone's DM keys and sent over the gateway (there is no REST route for one),
    /// which an app woken for a notification's action doesn't open.
    static var categories: Set<UNNotificationCategory> {
        let reply = UNTextInputNotificationAction(identifier: "reply", title: "Reply", options: [],
                                                  textInputButtonTitle: "Send", textInputPlaceholder: "Message")
        let read = UNNotificationAction(identifier: "read", title: "Mark as read", options: [])
        return [
            UNNotificationCategory(identifier: PushCategory.message, actions: [reply, read], intentIdentifiers: ["INSendMessageIntent"]),
            UNNotificationCategory(identifier: PushCategory.dm, actions: [read], intentIdentifiers: ["INSendMessageIntent"]),
        ]
    }

    // MARK: Registering

    func signedIn(_ session: Session) {
        self.session = session
        registeredToken = nil
        refresh()
    }

    /// At sign-in and back on screen, where notifications may have been turned on or off in
    /// Settings: the system asks the first time; a phone that may notify registers (its token can
    /// change), one that may not is taken off the server.
    func refresh() {
        Task { await askAndRegister() }
    }

    private func askAndRegister() async {
        guard session != nil else { return }
        #if DEBUG
        // Screenshots: no question over the screen (`-FluxNoPush YES`).
        if UserDefaults.standard.bool(forKey: "FluxNoPush") { return }
        #endif
        let center = UNUserNotificationCenter.current()
        switch await center.notificationSettings().authorizationStatus {
        case .notDetermined:
            guard (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) == true else { return }
        case .denied:
            await unregister()
            return
        default:
            break
        }
        UIApplication.shared.registerForRemoteNotifications()
    }

    /// The system's token for this phone, given after every registration.
    func received(deviceToken data: Data) {
        deviceToken = data.hexToken
        Task { await register() }
    }

    private func register() async {
        guard let session, let deviceToken, registeredToken != deviceToken else { return }
        do {
            try await session.api.registerForPush(deviceToken: deviceToken, environment: PushEnvironment.current)
            registeredToken = deviceToken
        } catch {
            // Tried again when the app is next on screen.
        }
    }

    private func unregister() async {
        guard let session, let token = registeredToken else { return }
        try? await session.api.unregisterForPush(deviceToken: token)
        registeredToken = nil
    }

    /// Signing out (or the session ending): the server stops pushing here, and nothing of the
    /// account stays on the lock screen or the icon.
    func signedOut(_ session: Session) async {
        if self.session === session {
            await unregister()
            self.session = nil
        }
        requested = nil
        placeNames = [:]
        let center = UNUserNotificationCenter.current()
        center.removeAllDeliveredNotifications()
        try? await center.setBadgeCount(0)
        // The people and conversations the notifications donated to the system go too.
        try? await INInteraction.deleteAll()
    }

    // MARK: The badge

    /// Leaving the screen: the badge becomes the server's count, which pushes keep current from
    /// then on (the server takes this phone to show it).
    func leftScreen(_ session: Session) {
        let api = session.api
        finishing("badge") {
            guard let count = try? await api.badge() else { return }
            try? await UNUserNotificationCenter.current().setBadgeCount(count)
        }
    }

    /// Runs `work` with the time the system gives an app leaving the screen to finish.
    private func finishing(_ name: String, _ work: @escaping @MainActor () async -> Void) {
        let app = UIApplication.shared
        let task = BackgroundTask()
        task.id = app.beginBackgroundTask(withName: name) { task.end() }
        Task {
            await work()
            task.end()
        }
    }

    // MARK: Taking back

    /// A channel was read up to `upTo` (a message's time; all of it when nil), here or on another
    /// device: the notifications that covers leave the lock screen and Notification Center.
    func takeBack(_ channelId: String, upTo: String?) async {
        await takeBack(channelId, through: upTo.flatMap(Timestamp.parse))
    }

    func takeBack(_ channelId: String, through limit: Date?) async {
        let center = UNUserNotificationCenter.current()
        let covered = await center.deliveredNotifications().compactMap { note -> String? in
            let shown = NotificationInfo(note.request.content, delivered: note.date)
            guard shown.push?.channelId == channelId || note.request.content.threadIdentifier == channelId else { return nil }
            guard let limit else { return note.request.identifier }
            return shown.sentAt <= limit ? note.request.identifier : nil
        }
        center.removeDeliveredNotifications(withIdentifiers: covered)
    }

    // MARK: Pushes and taps

    /// A push the app hears itself: a read elsewhere (woken in the background for it), or any push
    /// while on screen.
    func received(_ info: NotificationInfo) async {
        guard let push = info.push, push.kind == .read, let channelId = push.channelId else { return }
        await takeBack(channelId, upTo: push.lastReadAt)
    }

    /// On screen: nothing for the channel being read, nor for a badge update; else a banner.
    func presentation(for info: NotificationInfo) -> UNNotificationPresentationOptions {
        guard let push = info.push else { return [.banner, .list] }
        switch push.kind {
        case .read, .badge:
            return [.badge]
        case .message, .dm:
            if push.channelId != nil, push.channelId == session?.chat.openChannel || push.channelId == session?.dms.openId { return [] }
            return AppConfig.silent ? [.banner, .list, .badge] : [.banner, .list, .sound, .badge]
        }
    }

    /// A tap opens the message's channel. Reply sends from the notification, and reads the channel
    /// up to what it sent; Mark as read reads it up to the message. Both reach every device.
    func respond(_ action: String, text: String?, to info: NotificationInfo) async {
        guard let push = info.push, let channelId = push.channelId else { return }
        if let place = info.place { placeNames[channelId] = place }
        switch action {
        case UNNotificationDefaultActionIdentifier:
            if push.kind == .dm { dmIds.insert(channelId) }
            requested = channelId
        case "reply":
            let text = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard push.kind == .message, !text.isEmpty, let api = api(),
                  let sent = try? await api.send(text, to: channelId, nonce: UUID().uuidString.lowercased()) else { return }
            try? await api.ack(channelId: channelId, messageId: sent.id)
            await takeBack(channelId, upTo: sent.createdAt)
        case "read":
            guard let messageId = push.messageId, let api = api() else { return }
            try? await api.ack(channelId: channelId, messageId: messageId)
            await takeBack(channelId, through: info.sentAt)
        default:
            break
        }
    }

    /// The session's client, or, when the app was started only to answer a notification, one from
    /// the sign-in the Keychain keeps.
    private func api() -> APIClient? {
        if let session { return session.api }
        guard let stored = Keychain.load() else { return nil }
        return APIClient(baseURL: stored.server ?? AppConfig.serverURL, token: stored.token)
    }
}

/// What the app reads of a notification: the server's push, and what the extension added to it
/// (when its message was sent, and where).
struct NotificationInfo: Sendable {
    let push: PushPayload?
    /// When the message was sent; when it was delivered if the extension couldn't say.
    let sentAt: Date
    let place: String?

    init(_ content: UNNotificationContent, delivered: Date) {
        self.init(userInfo: content.userInfo, delivered: delivered)
    }

    init(userInfo: [AnyHashable: Any], delivered: Date = Date()) {
        push = PushPayload(userInfo: userInfo)
        let added = userInfo["flux"] as? [String: Any]
        sentAt = (added?["createdAt"] as? String).flatMap(Timestamp.parse) ?? delivered
        place = added?["place"] as? String
    }
}

/// The APNs environment this build's pushes come from, as the server must address them: the
/// sandbox for what Xcode signs for development (and the simulator), production for TestFlight and
/// the App Store, whose builds carry no provisioning profile.
enum PushEnvironment {
    static var current: String {
        #if targetEnvironment(simulator)
        return "sandbox"
        #else
        guard let file = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
              let data = try? Data(contentsOf: file) else { return "production" }
        // The profile's plist sits in its signature's envelope as plain text.
        let text = String(decoding: data, as: UTF8.self)
        guard let key = text.range(of: "<key>aps-environment</key>") else { return "production" }
        return text[key.upperBound...].prefix(64).contains("<string>development</string>") ? "sandbox" : "production"
        #endif
    }
}

/// A background task's id, ended once.
@MainActor
private final class BackgroundTask {
    var id = UIBackgroundTaskIdentifier.invalid

    func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}
