@testable import Flux
import UserNotifications
import XCTest

/// The app's side of a read on another device (PushCenter): the server's read push wakes the app,
/// which takes back the notifications the read covers and leaves the rest. A simulator can't wake
/// an app for a push (it asks for a background fetch the app doesn't do), so the push is handed to
/// the app here as the system hands it on a phone.
@MainActor
final class PushCenterTests: XCTestCase {
    let center = UNUserNotificationCenter.current()

    override func setUp() async throws {
        UserDefaults.standard.set(true, forKey: "FluxSilent")
        center.removeAllDeliveredNotifications()
    }

    override func tearDown() async throws {
        center.removeAllDeliveredNotifications()
    }

    /// A notification the extension filled in: the push, and when its message was sent.
    private func deliver(_ id: String, in channel: String, sentAt: String) async throws {
        let content = UNMutableNotificationContent()
        content.body = "New message"
        content.threadIdentifier = channel
        content.userInfo = [
            "aps": ["alert": ["body": "New message"], "thread-id": channel],
            "flux": ["kind": "message", "channelId": channel, "messageId": id, "createdAt": sentAt],
        ]
        try await center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }

    private func delivered() async -> Set<String> {
        Set(await center.deliveredNotifications().map(\.request.identifier))
    }

    func testAReadElsewhereTakesBackWhatItCovers() async throws {
        try await deliver("first", in: "general", sentAt: "2026-12-07T12:00:01.000000+00:00")
        try await deliver("later", in: "general", sentAt: "2026-12-07T12:00:03.000000+00:00")
        try await deliver("other", in: "builds", sentAt: "2026-12-07T12:00:01.000000+00:00")
        var shown = await delivered()
        for _ in 0..<40 where shown.count < 3 {
            try await Task.sleep(for: .milliseconds(50))
            shown = await delivered()
        }
        XCTAssertEqual(shown, ["first", "later", "other"])

        // Read in general up to 12:00:02, on the desktop (Fixtures/contract/push-read.json's shape).
        let read: [AnyHashable: Any] = [
            "aps": ["badge": 1, "content-available": 1],
            "flux": ["kind": "read", "channelId": "general", "lastReadAt": "2026-12-07T12:00:02.000000+00:00"],
        ]
        await PushCenter.shared.received(NotificationInfo(userInfo: read))
        let afterRead = await delivered()
        XCTAssertEqual(afterRead, ["later", "other"])

        // Reading a channel here, to its newest message (ChatStore's onRead), takes back all of it.
        await PushCenter.shared.takeBack("general", upTo: nil)
        let afterReadingHere = await delivered()
        XCTAssertEqual(afterReadingHere, ["other"])
    }

    func testOnScreenAMessageIsABannerAndABadgeUpdateShowsNothing() {
        let push: [AnyHashable: Any] = ["flux": ["kind": "message", "channelId": "general", "messageId": "m"]]
        let badge: [AnyHashable: Any] = ["aps": ["badge": 0], "flux": ["kind": "badge"]]
        // No channel open: a banner, without sound (FluxSilent).
        XCTAssertEqual(PushCenter.shared.presentation(for: NotificationInfo(userInfo: push)), [.banner, .list, .badge])
        // A badge update shows nothing.
        XCTAssertEqual(PushCenter.shared.presentation(for: NotificationInfo(userInfo: badge)), [.badge])
    }
}
