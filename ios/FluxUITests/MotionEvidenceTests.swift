import FluxProtocol
import XCTest

/// Home's comings and goings, each done once with time to watch, for a recording of the screen
/// (docs/MOTION.md, "iPhone"): the channel menu, a channel swapping in from below and from above, a
/// message rising in, someone typing, reactions, a mention's badges, a room going live and people
/// joining it, a toast, the edit bar, a message deleted, the jump to the newest, search and the
/// composer's suggestions. Each step prints `MOTION <name> <unix time>` as it starts, so a
/// recording can be cut there. Run on demand, not in the selftest:
///
///   TEST_RUNNER_FLUX_MOTION=1 xcodebuild ... -only-testing:FluxUITests/MotionEvidenceTests test
@MainActor
final class MotionEvidenceTests: XCTestCase {
    let server = URL(string: ProcessInfo.processInfo.environment["FLUX_TEST_SERVER"] ?? "http://127.0.0.1:5250")!

    override func setUp() async throws {
        guard ProcessInfo.processInfo.environment["FLUX_MOTION"] != nil else {
            throw XCTSkip("motion recordings run with FLUX_MOTION=1")
        }
        continueAfterFailure = true
    }

    func testHomeMotion() async throws {
        let maya = try await Peer.signIn("maya", server: server)
        let tim = try await Peer.signIn("tim", server: server)
        defer {
            maya.gateway.stop()
            tim.gateway.stop()
        }
        let reader = try await APIClient(baseURL: server).signInLocally(username: "watcher")
        let general = try await maya.channel(named: "general")
        _ = try await tim.channel(named: "general")
        let servers = try await maya.api.servers()
        let community = try XCTUnwrap(servers.first)
        let existing = try await maya.api.channels(serverId: community.id)
        let below: Channel
        if let found = existing.first(where: { $0.name == "zz-below" }) {
            below = found
        } else {
            below = try await maya.ownerMakesChannel("zz-below", server: server)
        }
        _ = try await maya.channel(named: below.name)
        // Enough history to read away from the newest.
        for n in 0..<24 { try await maya.say("earlier line \(n)", in: general) }

        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxNoPush", "YES",
                                "-FluxServerURL", server.absoluteString, "-FluxDevToken", reader.token, "-FluxOpen", "general"]
        app.launch()
        let bar = app.buttons["channel-menu"]
        XCTAssertTrue(bar.waitForExistence(timeout: 20))
        XCTAssertTrue(app.staticTexts["earlier line 23"].waitForExistence(timeout: 20))
        try await pause(1.5)

        // The channel menu, down and up.
        mark("menu-open"); bar.tap(); try await pause(1.2)
        mark("menu-close"); bar.tap(); try await pause(1.2)

        // A channel further down the list, then back up to general.
        bar.tap(); try await pause(0.8)
        mark("switch-down"); app.buttons["menu-channel-\(below.name)"].tap(); try await pause(1.4)
        bar.tap(); try await pause(0.8)
        mark("switch-up"); app.buttons["menu-channel-general"].tap(); try await pause(1.4)

        // A message rising in at the bottom, then someone typing.
        mark("message-rise"); try await maya.say("rising hello", in: general); try await pause(1.4)
        mark("typing-in"); maya.gateway.send(.typingStart(channelId: general.id)); try await pause(1.6)
        mark("typing-out"); maya.gateway.send(.typingStop(channelId: general.id)); try await pause(1.4)

        // Reactions: the first pops in with its row, a second beside it, a count rolling up.
        let hello = try await maya.message(containing: "rising hello", in: general)
        mark("reaction-first"); try await maya.react("🔥", to: hello); try await pause(1.4)
        mark("reaction-second"); try await tim.react("👍", to: hello); try await pause(1.4)
        mark("reaction-count"); try await tim.react("🔥", to: hello); try await pause(1.4)

        // A mention elsewhere: the @ badge and the channel bar's dot pop in.
        mark("badge-pop"); try await maya.say("@watcher look here", in: below); try await pause(1.6)

        // A room goes live: the chip slides in, maya's face moves to the front, ringed; in the
        // menu, the room's row and tim joining it; then both leave.
        let room = try await maya.makeRoom("Motion room")
        mark("room-live"); let mayaIn = try await maya.join(room); try await pause(1.8)
        bar.tap(); try await pause(1.0)
        mark("room-joined"); let timIn = try await tim.join(room); try await pause(1.6)
        mark("room-left"); timIn.cancel(with: .normalClosure, reason: nil); try await pause(1.8)
        bar.tap(); try await pause(1.0)
        mark("room-empty"); mayaIn.cancel(with: .normalClosure, reason: nil); try await pause(5)

        // A toast: Copy text.
        app.staticTexts["rising hello"].press(forDuration: 0.6)
        XCTAssertTrue(app.buttons["action-Copy text"].waitForExistence(timeout: 5))
        mark("toast"); app.buttons["action-Copy text"].tap(); try await pause(3.2)

        // The edit bar, in and out; then the message deleted.
        let composer = app.textViews["composer"].exists ? app.textViews["composer"] : app.textFields["composer"]
        composer.tap()
        composer.typeText("edit me")
        app.buttons["send"].tap()
        XCTAssertTrue(app.staticTexts["edit me"].waitForExistence(timeout: 10))
        try await pause(1.0)
        app.staticTexts["edit me"].press(forDuration: 0.6)
        XCTAssertTrue(app.buttons["action-Edit message"].waitForExistence(timeout: 5))
        mark("edit-in"); app.buttons["action-Edit message"].tap(); try await pause(1.4)
        mark("edit-out"); app.buttons["Cancel edit"].tap(); try await pause(1.4)
        app.staticTexts["edit me"].press(forDuration: 0.6)
        XCTAssertTrue(app.buttons["action-Delete message"].waitForExistence(timeout: 5))
        app.buttons["action-Delete message"].tap()
        let confirm = app.alerts["Delete message"].buttons["Delete"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        mark("delete"); confirm.tap(); try await pause(1.6)

        // Reading away from the newest, then something new: the jump to it rises.
        app.swipeDown(velocity: .fast)
        try await pause(1.0)
        mark("jump-in"); try await maya.say("while you read up", in: general); try await pause(1.6)
        let jump = app.buttons["jump-to-present"]
        mark("jump-out"); if jump.exists { jump.tap() }; try await pause(1.6)

        // Search in and out.
        mark("search-in"); app.buttons["search"].tap(); try await pause(1.2)
        mark("search-out"); app.buttons["search-back"].tap(); try await pause(1.2)

        // The composer's suggestions, over the field.
        composer.tap()
        try await pause(0.8)
        mark("suggestions-in"); composer.typeText("@ma"); try await pause(1.4)
        mark("suggestions-out"); composer.typeText(XCUIKeyboardKey.delete.rawValue + XCUIKeyboardKey.delete.rawValue + XCUIKeyboardKey.delete.rawValue)
        try await pause(1.4)
        mark("done")
    }

    /// The call's stage, as the desktop's callMotion strips have it, on the fixture's people
    /// (`-FluxStage`, StageTests): joining 3 to 4, 4 to 5 (the size step), leaving 5 to 4, a stream
    /// starting and stopping on six, the tabs Voice to Music to Streams and back, someone's volume
    /// opening and closing, and a dozen's last joining.
    func testStageMotion() async throws {
        let reader = try await APIClient(baseURL: server).signInLocally(username: "stagewatcher")
        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxNoPush", "YES", "-FluxServerURL", server.absoluteString,
                                "-FluxDevToken", reader.token, "-FluxStage", "3", "-FluxStageControls", "YES"]
        if let screen = ProcessInfo.processInfo.environment["FLUX_STAGE_SCREEN"] { app.launchArguments += ["-FluxStageScreen", screen] }
        app.launch()
        let join = app.buttons["fixture-join"]
        XCTAssertTrue(join.waitForExistence(timeout: 20))
        let leave = app.buttons["fixture-leave"]
        let stream = app.buttons["fixture-stream"]
        try await pause(2)
        mark("join-3-4"); join.tap(); try await pause(1.4)
        mark("join-4-5"); join.tap(); try await pause(1.4)
        mark("leave-5-4"); leave.tap(); try await pause(1.4)
        join.tap(); try await pause(0.6)
        join.tap(); try await pause(1.2)
        mark("stream-starts"); stream.tap(); try await pause(1.6)
        mark("stream-stops"); stream.tap(); try await pause(1.6)
        mark("tab-voice-music"); app.buttons["room-tab-music"].tap(); try await pause(1.2)
        mark("tab-music-streams"); app.buttons["room-tab-streams"].tap(); try await pause(1.2)
        mark("tab-streams-voice"); app.buttons["room-tab-voice"].tap(); try await pause(1.4)
        mark("volume-open"); app.buttons["stage-face-u-tim"].tap(); try await pause(1.2)
        mark("volume-close"); app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.86)).tap(); try await pause(1.2)
        for _ in 0..<5 { join.tap(); try await pause(0.5) }
        try await pause(1)
        mark("join-11-12"); join.tap(); try await pause(1.4)
        mark("done")
    }
}

/// A call's comings and goings, with the voice test's harness (ios/scripts/voicetest.sh's stack):
/// the call bar in, dana's face joining, mute and deafen turning, her face leaving, the menu's room
/// row, the bar out. Run on demand with FLUX_MOTION=1, as MotionEvidenceTests.
extension VoiceCallTests {
    func testMotionInACall() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard environment["FLUX_MOTION"] != nil, let address = environment["FLUX_VOICE_HARNESS"], let url = URL(string: address) else {
            throw XCTSkip("motion recordings run with FLUX_MOTION=1 and the voice harness")
        }
        let harness = Harness(url: url)
        let setup = try await harness.setup()
        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxServerURL", setup.phoneServer,
                                "-FluxDevToken", setup.phoneToken, "-FluxCallProbe", url.appending(path: "phone").absoluteString,
                                "-FluxCallTone", "660", "-FluxNoPush", "YES", "-FluxRoom", setup.roomName]
        app.launch()
        let join = app.buttons["join-\(setup.roomId)"]
        XCTAssertTrue(join.waitForExistence(timeout: 20))
        try await pause(1.2)
        mark("call-join"); join.tap(); try await pause(2.5)
        mark("face-join"); try await harness.command("dana", "join", setup.roomId); try await pause(3)
        mark("mute"); app.buttons["call-mute"].tap(); try await pause(1.4)
        mark("unmute"); app.buttons["call-mute"].tap(); try await pause(1.4)
        mark("deafen"); app.buttons["call-deafen"].tap(); try await pause(1.4)
        mark("undeafen"); app.buttons["call-deafen"].tap(); try await pause(1.4)
        mark("menu-room"); app.buttons["channel-menu"].tap(); try await pause(1.6)
        mark("face-leave"); try await harness.command("dana", "leave", nil); try await pause(2.4)
        app.buttons["channel-menu"].tap(); try await pause(1.2)
        mark("call-leave"); app.buttons["call-leave"].tap(); try await pause(2.5)
        mark("done")
    }
}

// MARK: Helpers

/// Says where a step starts, for cutting the recording there.
private func mark(_ name: String) {
    print(String(format: "MOTION %@ %.3f", name, Date().timeIntervalSince1970))
}

private func pause(_ seconds: Double) async throws {
    try await Task.sleep(for: .milliseconds(Int(seconds * 1000)))
}
