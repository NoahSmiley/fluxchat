import FluxProtocol
import XCTest

/// Pushes end to end on the dev stack: the app registers this simulator with the server; away from
/// the app, a mention makes the server push through the fake Apple service
/// (ios/scripts/fake-apns.mjs), which hands each push to this simulator with `simctl push`. That
/// path skips the notification extension (the simulator adds the push to the notification center
/// itself), so the notification says what the server's push says, "New message";
/// FluxNotificationsTests runs the extension on its own. What is checked here: the push arrives,
/// the badge is the server's count and clears when the channel is read on another device, a tap
/// opens the channel and reading it takes the notifications back, and Reply sends from a
/// notification.
@MainActor
final class NotificationTests: XCTestCase {
    let server = URL(string: ProcessInfo.processInfo.environment["FLUX_TEST_SERVER"] ?? "http://127.0.0.1:5250")!
    let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")

    override func setUp() {
        continueAfterFailure = false
    }

    func testAPushArrivesWithTheBadgeThatReadingClearsEverywhere() async throws {
        let tag = String(UUID().uuidString.prefix(6)).lowercased()
        let maya = try await Peer.signIn("maya", server: server)
        defer { maya.gateway.stop() }
        let me = try await APIClient(baseURL: server).signInLocally(username: "rae\(tag)")
        let general = try await maya.channel(named: "general")
        let app = try launch(as: me)

        // Away from the app, a mention is pushed, and the icon counts it.
        try await leave()
        let question = "@rae\(tag) are we on tonight \(tag)?"
        try await maya.say(question, in: general)
        _ = try await banner()
        keep("14 pushed")
        try await expectBadge("1 new item")

        // Read on another device: the server pushes the new count, and the icon clears.
        let sent = try await maya.message(containing: question, in: general)
        try await APIClient(baseURL: server, token: me.token).ack(channelId: general.id, messageId: sent.id)
        try await expectBadge(nil)
        keep("15 read elsewhere")

        // Another mention; a tap opens general on it.
        let again = "@rae\(tag) lunch first \(tag)?"
        try await maya.say(again, in: general)
        try await banner().tap()
        try require(app.staticTexts[again], "the tap opens its channel", timeout: 15)
        keep("16 opened")

        // Read here: the icon is clear when the app leaves the screen, and general's notifications
        // have gone from the list.
        try await leave()
        try await expectBadge(nil)
        let stillListed = try await listed()
        XCTAssertFalse(stillListed, "reading the channel takes its notifications back")
        keep("17 taken back")
    }

    func testReplyFromANotification() async throws {
        let tag = String(UUID().uuidString.prefix(6)).lowercased()
        let maya = try await Peer.signIn("maya", server: server)
        defer { maya.gateway.stop() }
        let me = try await APIClient(baseURL: server).signInLocally(username: "rae\(tag)")
        let general = try await maya.channel(named: "general")
        _ = try launch(as: me)
        try await leave()

        try await maya.say("@rae\(tag) bring the cables \(tag)", in: general)
        // A long press opens its actions; Reply takes the text and sends it from there.
        try await banner().press(forDuration: 1.0)
        let reply = springboard.buttons["Reply"]
        try require(reply, "the notification offers Reply", timeout: 10)
        XCTAssertTrue(springboard.buttons["Mark as read"].exists)
        keep("18 actions")
        reply.tap()
        springboard.typeText("On it \(tag)")
        // Return starts a new line in the reply field; Send sends.
        springboard.buttons["Send"].tap()
        let answer = try await maya.message(containing: "On it \(tag)", in: general)
        XCTAssertEqual(answer.senderId, me.user.id)
    }

    // MARK: Helpers

    /// The app signed in as `person` from a clean slate (no notifications, no badge),
    /// notifications allowed, the channels on screen.
    private func launch(as person: SignedIn) throws -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxServerURL", server.absoluteString,
                                "-FluxDevToken", person.token]
        app.launch()
        // The system asks once whether Flux may notify: yes.
        let allow = springboard.alerts.buttons["Allow"]
        if allow.waitForExistence(timeout: 5) { allow.tap() }
        try require(app.buttons["channel-general"], timeout: 15)
        // The server must have this phone before the app leaves: a new simulator is given its
        // push token some seconds after notifications are allowed, and a mention sent before the
        // server has it is pushed nowhere.
        try require(app.descendants(matching: .any)["push-registered"], "the phone registers for pushes", timeout: 30)
        return app
    }

    /// To the home screen, and long enough for the app to close its socket and set its badge: the
    /// server pushes to someone away.
    private func leave() async throws {
        XCUIDevice.shared.press(.home)
        try await Task.sleep(for: .seconds(2))
    }

    private var flux: XCUIElementQuery {
        springboard.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier == 'NotificationShortLookView' AND label CONTAINS 'New message'"))
    }

    /// The Flux banner on screen, as the server's push says it.
    private func banner(timeout: TimeInterval = 20) async throws -> XCUIElement {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            for index in 0..<flux.count where flux.element(boundBy: index).isHittable {
                return flux.element(boundBy: index)
            }
            try await Task.sleep(for: .milliseconds(200))
        }
        keep("missing: the push arrives")
        XCTFail("no Flux notification came")
        throw Missing()
    }

    /// Whether Notification Center lists a Flux notification, opened from the top and closed again.
    private func listed() async throws -> Bool {
        let top = springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.005))
        top.press(forDuration: 0.1, thenDragTo: springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.7)))
        try await Task.sleep(for: .seconds(1))
        keep("notification center")
        let found = flux.count > 0
        XCUIDevice.shared.press(.home)
        return found
    }

    /// The icon's badge as SpringBoard says it ("1 new item"), or none.
    private func expectBadge(_ value: String?, timeout: TimeInterval = 20) async throws {
        let icon = springboard.icons["Flux"]
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            let shown = (icon.value as? String).flatMap { $0.isEmpty ? nil : $0 }
            if shown == value { return }
            try await Task.sleep(for: .milliseconds(250))
        }
        XCTFail("the badge says \(String(describing: icon.value)), not \(String(describing: value))")
    }

    private func require(_ element: XCUIElement, _ what: String = "", timeout: TimeInterval) throws {
        guard element.waitForExistence(timeout: timeout) else {
            keep("missing: \(what)")
            XCTFail(what.isEmpty ? "\(element) never appeared" : what)
            throw Missing()
        }
    }

    private struct Missing: Error {}

    private func keep(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
