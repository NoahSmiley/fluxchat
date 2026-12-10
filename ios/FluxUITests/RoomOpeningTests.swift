import FluxProtocol
import XCTest

/// Opening a room on the phone, as the desktop's Create room does, with the voice test's harness
/// (ios/scripts/voicetest.sh runs every VoiceCallTests test; without it this one is skipped): the
/// row opens "Room n" and the phone lands in its call, encrypted; the row goes while the rules say
/// no (you alone in your room, then dana alone in it) and comes back when a room may open.
extension VoiceCallTests {
    func testARoomOpenedOnThePhoneHasItsCall() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let address = environment["FLUX_VOICE_HARNESS"], let url = URL(string: address) else {
            throw XCTSkip("needs the voice harness: ios/scripts/voicetest.sh")
        }
        let server = URL(string: environment["FLUX_TEST_SERVER"] ?? "http://127.0.0.1:5270")!
        let harness = Harness(url: url)
        let setup = try await harness.setup()
        let phone = try XCTUnwrap(setup.ids["phone"])
        let api = APIClient(baseURL: server, token: setup.phoneToken)

        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxServerURL", server.absoluteString,
                                "-FluxDevToken", setup.phoneToken, "-FluxCallProbe", url.appending(path: "phone").absoluteString,
                                "-FluxCallTone", "660", "-FluxMenu", "YES"]
        app.launch()

        // Nobody is in a room: Create room, at the foot of the rooms in the channel bar's menu.
        let create = app.buttons["menu-create-room"]
        try await see(create, in: app, "the channel menu offers Create room", timeout: 20)
        snapshot(app, "room 1 create room")
        create.tap()

        // Into the new room's call, encrypted, the bar naming it.
        try await wait("the phone's call in its new room is encrypted", timeout: 30) {
            let state = try await harness.state()
            return state.phone?.phase == "connected" && state.phone?.e2ee == "encrypted"
        }
        let bar = app.buttons["call-room"]
        XCTAssertTrue(bar.waitForExistence(timeout: 5), "the call bar shows")
        let servers = try await api.servers()
        let community = try XCTUnwrap(servers.first)
        let channels = try await api.channels(serverId: community.id)
        let room = try XCTUnwrap(channels.first { $0.isRoom && $0.creatorId == phone && bar.label.hasPrefix($0.name) },
                                 "the server has the phone's room, named as the bar says: \(bar.label)")
        XCTAssertTrue(room.name.hasPrefix("Room "), "named Room n: \(room.name)")
        snapshot(app, "room 2 in its call")

        // Alone in it, the phone can't open another; dana joining lets it again.
        openMenu(app)
        try await gone(create, "Create room goes while you're alone in a room")
        try await harness.command("dana", "join", room.id)
        try await wait("dana is in the phone's room") { try await harness.state().peer("dana")?.occupants.contains(phone) == true }
        try await see(create, in: app, "with company, Create room is back", timeout: 10)

        // The phone leaves: dana is alone in an open room, so join her instead.
        app.buttons["call-leave"].tap()
        try await wait("the phone is out") { try await harness.state().phone?.phase == "idle" }
        try await gone(create, "Create room goes while someone is alone in a room you could join")
        snapshot(app, "room 3 someone alone")
        try await harness.command("dana", "leave", nil)
        try await see(create, in: app, "with nobody alone, Create room is back", timeout: 10)
    }

    // MARK: Helpers (VoiceCallTests' own are its file's)

    /// The channel menu down from Home's channel bar (Create room closes it), waited for, so what
    /// it lacks is checked in it.
    private func openMenu(_ app: XCUIApplication) {
        let menu = app.descendants(matching: .any)["channel-switcher"]
        if !menu.exists { app.buttons["channel-menu"].tap() }
        XCTAssertTrue(menu.waitForExistence(timeout: 5), "the channel menu drops")
    }

    private func see(_ element: XCUIElement, in app: XCUIApplication, _ what: String, timeout: TimeInterval) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if element.exists {
                for _ in 0..<4 where !element.isHittable { app.swipeUp(velocity: .slow) }
                if element.isHittable { return }
            }
            try await Task.sleep(for: .milliseconds(200))
        }
        XCTFail(what)
        throw RoomTestMissing()
    }

    private func gone(_ element: XCUIElement, _ what: String, timeout: TimeInterval = 10) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while element.exists {
            guard Date() < deadline else {
                XCTFail(what)
                throw RoomTestMissing()
            }
            try await Task.sleep(for: .milliseconds(200))
        }
    }

    private func wait(_ what: String, timeout: TimeInterval = 20, _ condition: () async throws -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while try await !condition() {
            guard Date() < deadline else {
                XCTFail("timed out: \(what)")
                throw RoomTestMissing()
            }
            try await Task.sleep(for: .milliseconds(250))
        }
    }

    private func snapshot(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}

private struct RoomTestMissing: Error {}
