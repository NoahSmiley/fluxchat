import FluxProtocol
import XCTest

/// Leaving a call from each place its bar shows, with the voice test's harness
/// (ios/scripts/voicetest.sh; without it this is skipped). Home's channel menu animates its rooms
/// and Create room as the call ends, so leaving with it open is done again and again: SwiftUI once
/// made the menu's rows on its render thread there, which traps (ChannelList.swift). Then with the
/// menu closed, from a thread over Home and from your notes; each time the app is still up, the
/// bar gone and the call over.
extension VoiceCallTests {
    func testLeavingACallFromEveryScreen() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let address = environment["FLUX_VOICE_HARNESS"], let url = URL(string: address) else {
            throw XCTSkip("needs the voice harness: ios/scripts/voicetest.sh")
        }
        let server = URL(string: environment["FLUX_TEST_SERVER"] ?? "http://127.0.0.1:5270")!
        let harness = Harness(url: url)
        let setup = try await harness.setup()
        guard setup.phase == "default" else { throw XCTSkip("for the server with its own settings (voicetest.sh's first phase)") }
        let api = APIClient(baseURL: server, token: setup.phoneToken)
        let servers = try await api.servers()
        let community = try XCTUnwrap(servers.first)
        // A room of its own: the phase's room is locked by the test before this one.
        let room = try await api.createRoom(serverId: community.id, name: "Leaving").id

        // A thread to leave from: started on a message in the community's first text channel.
        let channels = try await api.channels(serverId: community.id)
        let text = try XCTUnwrap(channels.first { $0.type == .text })
        let starter = try await api.send("leaving from a thread", to: text.id, nonce: UUID().uuidString)
        let thread = try await api.createThread(channelId: text.id, messageId: starter.id, name: "leaving")

        // dana keeps the room open between the phone's calls; with her alone in it Create room goes,
        // and it comes back each time the phone joins her.
        try await harness.command("dana", "join", room)
        try await until(harness, "dana is in the room") { $0.peer("dana")?.connected == true }

        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxServerURL", setup.phoneServer,
                                "-FluxDevToken", setup.phoneToken, "-FluxCallProbe", url.appending(path: "phone").absoluteString,
                                "-FluxCallTone", "660", "-FluxNoPush", "YES", "-FluxOpen", text.name]
        app.launch()
        let menu = app.descendants(matching: .any)["channel-switcher"]
        let leave = app.buttons["call-leave"]
        try need(app.buttons["channel-menu"], "Home's channel bar", timeout: 20)

        // Home, the menu open: in from its room row's Join, out from the bar over the chat, the menu
        // open all the while as its rooms and Create room change (FLUX_LEAVING_ROUNDS times, 5 by
        // default).
        let rounds = max(1, Int(environment["FLUX_LEAVING_ROUNDS"] ?? "") ?? 5)
        for round in 1...rounds {
            try await join(app, room, harness, from: menu)
            leave.tap()
            try await out(app, harness, "Home with the menu open, round \(round)")
            XCTAssertTrue(menu.exists, "the menu is still open after round \(round)")
        }

        // Home, the menu closed.
        try await join(app, room, harness, from: menu)
        app.buttons["channel-menu"].tap()
        try await gone(menu, "the menu closes")
        leave.tap()
        try await out(app, harness, "Home with the menu closed")

        // A thread over Home, opened from the menu.
        try await join(app, room, harness, from: menu)
        app.buttons["menu-thread-\(thread.name)"].tap()
        try need(app.staticTexts["leaving from a thread"], "the thread opens over Home", timeout: 10)
        leave.tap()
        try await out(app, harness, "a thread")
        app.buttons["back"].tap()

        // Your notes, from the direct messages.
        try await join(app, room, harness, from: menu)
        app.buttons["channel-menu"].tap()
        try await gone(menu, "the menu closes")
        app.buttons["messages"].tap()
        try need(app.buttons["dm-notes"], "the direct messages list your notes", timeout: 10)
        app.buttons["dm-notes"].tap()
        try need(leave, "the call bar shows over your notes", timeout: 10)
        leave.tap()
        try await out(app, harness, "your notes")
        try await harness.command("dana", "leave", nil)
    }

    // MARK: Helpers (VoiceCallTests' own are its file's)

    /// Into the room's call from its row in Home's channel menu, opened if it isn't.
    private func join(_ app: XCUIApplication, _ room: String, _ harness: Harness, from menu: XCUIElement) async throws {
        if !menu.exists { app.buttons["channel-menu"].tap() }
        try need(menu, "the channel menu drops", timeout: 5)
        let join = app.buttons["join-\(room)"]
        try need(join, "the room's Join in the menu", timeout: 10)
        join.tap()
        try need(app.buttons["call-leave"], "the call bar shows", timeout: 10)
        try await until(harness, "the phone is in the call") { $0.phone?.phase == "connected" }
    }

    /// The call over, the bar gone and the app still up.
    private func out(_ app: XCUIApplication, _ harness: Harness, _ place: String) async throws {
        try await until(harness, "the phone is out of the call (\(place))") { $0.phone?.phase == "idle" }
        try await gone(app.buttons["call-leave"], "the call bar goes (\(place))")
        // The rooms and Create room settle (an empty room closes 3 s after its last person left).
        try await Task.sleep(for: .seconds(1))
        XCTAssertEqual(app.state, .runningForeground, "the app is still up after leaving from \(place)")
    }

    private func need(_ element: XCUIElement, _ what: String, timeout: TimeInterval) throws {
        guard element.waitForExistence(timeout: timeout) else {
            XCTFail(what)
            throw LeavingTestMissing()
        }
    }

    private func gone(_ element: XCUIElement, _ what: String, timeout: TimeInterval = 10) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while element.exists {
            guard Date() < deadline else {
                XCTFail(what)
                throw LeavingTestMissing()
            }
            try await Task.sleep(for: .milliseconds(200))
        }
    }

    private func until(_ harness: Harness, _ what: String, timeout: TimeInterval = 20, _ condition: (Harness.State) -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while try await !condition(harness.state()) {
            guard Date() < deadline else {
                XCTFail("timed out: \(what)")
                throw LeavingTestMissing()
            }
            try await Task.sleep(for: .milliseconds(250))
        }
    }
}

private struct LeavingTestMissing: Error {}
