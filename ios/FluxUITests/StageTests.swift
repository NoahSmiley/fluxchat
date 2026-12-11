import FluxProtocol
import XCTest

/// The call's stage in the room's sheet (Screens/Room/Stage.swift), with the desktop's fixture
/// people (`-FluxStage`, StageFixture.swift) on the dev stack: faces take their size from the
/// headcount and 1 to 12 fit without scrolling; a stream takes the stage with the faces a strip
/// under it that slides sideways; the marks say mute, deafen, a moderator's, connecting and a
/// stream; a tap on a face is their volume and a tap on a name their card. With people in a real
/// call (VoiceCallTests.testTheCallsStage, RoomMediaUITests) the same is checked against the call.
@MainActor
final class StageTests: XCTestCase {
    let server = URL(string: ProcessInfo.processInfo.environment["FLUX_TEST_SERVER"] ?? "http://127.0.0.1:5250")!

    override func setUp() async throws {
        continueAfterFailure = false
    }

    /// 112 alone, 96 up to four, 80 for six, 72 for nine, 64 for a dozen, in rows of three, each
    /// whole on screen between the tabs and the sheet's foot.
    func testFacesTakeTheirSizeFromTheHeadcount() async throws {
        for (count, size) in [(1, 112.0), (3, 96.0), (4, 96.0), (6, 80.0), (9, 72.0), (12, 64.0)] {
            let app = try await launch("\(count)")
            let faces = (0..<count).map { app.buttons["stage-face-\(Self.id($0))"] }
            try require(faces[count - 1], "the stage shows \(count)", timeout: 20)
            let tabs = app.buttons["room-tab-voice"].frame
            let window = app.windows.firstMatch.frame
            var rows: [CGFloat: Int] = [:]
            for (index, face) in faces.enumerated() {
                XCTAssertEqual(face.frame.width, size, accuracy: 0.5, "\(count) people: face \(index) is \(size)")
                XCTAssertGreaterThan(face.frame.minY, tabs.maxY, "\(count) people: face \(index) is under the tabs")
                let name = app.buttons["stage-name-\(Self.id(index))"]
                XCTAssertLessThanOrEqual(name.frame.minY + 18, window.maxY, "\(count) people: name \(index) is on screen")
                rows[face.frame.midY.rounded(), default: 0] += 1
            }
            XCTAssertLessThanOrEqual(rows.values.max() ?? 0, 3, "\(count) people: rows of three at most")
            if count == 4 { XCTAssertEqual(rows.values.sorted(), [2, 2], "four as two over two") }
            if count == 12 { XCTAssertEqual(rows.count, 4, "a dozen as four rows") }
            keep(app, "stage \(count)")
            app.terminate()
        }
    }

    /// The stream on the stage, the faces a strip of 40 under it: six don't fit across, so the
    /// strip slides sideways to the last; the sharer's face carries the screen mark. When the
    /// stream stops the faces are the stage again.
    func testAStreamTakesTheStage() async throws {
        let app = try await launch("6,stream", controls: true)
        let stream = app.descendants(matching: .any)["stage-stream"]
        try require(stream, "the stream is on the stage", timeout: 20)
        let strip = app.descendants(matching: .any)["stage-strip"]
        XCTAssertTrue(strip.exists, "the faces are a strip")
        XCTAssertFalse(app.descendants(matching: .any)["stage-faces"].exists, "and not a stage")
        let first = app.buttons["stage-face-u-noah"]
        // 40-point faces, 44 to touch, in one row under the stream, at the stage's foot.
        XCTAssertEqual(first.frame.width, 44, accuracy: 0.5, "strip faces are 40, 44 to touch")
        let tops = Set((0..<6).map { app.buttons["stage-face-\(Self.id($0))"].frame.minY.rounded() })
        XCTAssertEqual(tops.count, 1, "the strip is one row: \(tops)")
        XCTAssertGreaterThan(first.frame.minY, stream.frame.maxY, "the strip is under the stream")
        XCTAssertGreaterThan(first.frame.minY, app.windows.firstMatch.frame.maxY * 0.8, "at the stage's foot")
        XCTAssertTrue(app.images["stage-sharing-u-jordan"].exists, "jordan's face says she shares the stream on the stage")
        XCTAssertEqual(app.images["stage-sharing-u-jordan"].label, "Sharing screen")
        let window = app.windows.firstMatch.frame
        let last = app.buttons["stage-face-u-riley"]
        XCTAssertGreaterThan(last.frame.maxX, window.maxX - 16, "the sixth is past the strip's end")
        keep(app, "stream")
        app.buttons["stage-face-u-sam"].swipeLeft()
        try await Task.sleep(for: .milliseconds(800))
        XCTAssertLessThanOrEqual(last.frame.maxX, window.maxX, "the strip slides to the last")
        keep(app, "stream strip slid")

        // The stream stops: the faces travel back onto the stage.
        app.buttons["fixture-stream"].tap()
        try await Task.sleep(for: .milliseconds(600))
        keep(app, "stream stopped")
        let faces = app.descendants(matching: .any)["stage-faces"]
        try require(faces, "the faces are the stage again", timeout: 5)
        try await Task.sleep(for: .milliseconds(600))
        XCTAssertFalse(stream.exists, "the stream is gone")
        XCTAssertEqual(first.frame.width, 80, accuracy: 0.5, "six at 80 again")
        // And starts again.
        app.buttons["fixture-stream"].tap()
        try require(stream, "the stream is back", timeout: 5)
        try await Task.sleep(for: .milliseconds(600))
        XCTAssertEqual(first.frame.width, 44, accuracy: 0.5, "back in the strip")
    }

    /// The marks: your own mute, others' mute and deafen, a moderator's, someone connecting, a volume
    /// you changed; a sharer whose stream isn't on the stage has a mark that puts it there.
    func testTheMarksSayWhatTheyAre() async throws {
        let app = try await launch("5,states")
        try require(app.buttons["stage-face-u-riley"], "the stage shows five", timeout: 20)
        XCTAssertEqual(app.images["stage-state-u-noah"].label, "Muted", "your own mute")
        XCTAssertEqual(app.images["stage-state-u-maya"].label, "Muted by a moderator", "a moderator's mute says so")
        XCTAssertFalse(app.images["stage-state-u-tim"].exists, "tim isn't muted")
        XCTAssertEqual(app.staticTexts["stage-volume-u-tim"].label, "35%", "the volume you set stays beside the name")
        let riley = app.buttons["stage-face-u-riley"]
        XCTAssertEqual(riley.label, "riley's profile", "someone connecting has no volume")
        XCTAssertEqual(riley.value as? String, "Connecting")
        XCTAssertEqual(app.buttons["stage-face-u-noah"].label, "noah's profile", "nor do you")
        XCTAssertEqual(app.buttons["stage-face-u-tim"].label, "Volume for tim", "someone else's face is their volume")
        keep(app, "states")
        app.terminate()

        let deafened = try await launch("6")
        try require(deafened.buttons["stage-face-u-sam"], "six", timeout: 20)
        XCTAssertEqual(deafened.images["stage-state-u-sam"].label, "Deafened", "a deafen beats a mute")
        deafened.terminate()

        // Two sharers: the one not on the stage has a mark that puts theirs there.
        let sharing = try await launch("6,stream2")
        try require(sharing.images["stage-sharing-u-jordan"], "jordan's stream on the stage", timeout: 20)
        let sam = sharing.buttons["stage-watch-u-sam"]
        XCTAssertEqual(sam.label, "Watch sam's screen")
        XCTAssertGreaterThanOrEqual(sam.frame.width, 44, "44 points to touch")
        sam.tap()
        try require(sharing.images["stage-sharing-u-sam"], "sam's mark puts his stream on the stage", timeout: 5)
        XCTAssertTrue(sharing.buttons["stage-watch-u-jordan"].waitForExistence(timeout: 3), "and jordan's can go back on it")
        XCTAssertEqual(sharing.descendants(matching: .any)["stage-stream"].label, "sam's screen")
    }

    /// A tap on someone's face opens their volume under their name; the slider moves it, the figure
    /// stays beside the name, and a tap elsewhere closes it. A tap on a name, or your own face,
    /// opens the card.
    func testVolumeOnTapAndTheCardFromTheName() async throws {
        let app = try await launch("6")
        let tim = app.buttons["stage-face-u-tim"]
        try require(tim, "tim's face", timeout: 20)
        tim.tap()
        let card = app.descendants(matching: .any)["stage-volume"]
        try require(card, "his volume opens", timeout: 5)
        XCTAssertGreaterThan(card.frame.minY, app.buttons["stage-name-u-tim"].frame.minY + 18, "under his name")
        let slider = app.sliders["stage-volume-slider"]
        XCTAssertEqual(slider.value as? String, "100%")
        // From the thumb at 100% (the middle of 0 to 200) a quarter of the way along.
        slider.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            .press(forDuration: 0.1, thenDragTo: slider.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.5)))
        try await Task.sleep(for: .milliseconds(300))
        let figure = app.staticTexts["stage-volume-u-tim"]
        XCTAssertTrue(figure.waitForExistence(timeout: 3), "the figure shows beside his name")
        let percent = Int(figure.label.dropLast()) ?? 0
        XCTAssertTrue((1...99).contains(percent), "turned down: \(figure.label)")
        XCTAssertEqual(slider.value as? String, figure.label, "the slider and the figure agree")
        keep(app, "volume")
        // A tap away closes it.
        app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.86)).tap()
        try await gone(card, "the volume closes on a tap elsewhere")
        XCTAssertTrue(figure.exists, "the figure stays")

        // The name opens the card; so does your own face.
        app.buttons["stage-name-u-maya"].tap()
        let profile = app.descendants(matching: .any)["profile-sheet"]
        try require(profile, "maya's name opens her card", timeout: 5)
        profile.swipeDown(velocity: .fast)
        try await gone(profile, "the card closes")
        app.buttons["stage-face-u-noah"].tap()
        try require(profile, "your own face opens your card", timeout: 5)
    }

    // MARK: Helpers

    static func id(_ index: Int) -> String {
        "u-" + ["noah", "tim", "maya", "jordan", "sam", "riley", "alex", "casey", "devon", "morgan", "quinn", "parker", "reese", "skyler"][index]
    }

    private func launch(_ spec: String, controls: Bool = false) async throws -> XCUIApplication {
        let reader = try await APIClient(baseURL: server).signInLocally(username: "stagewatcher")
        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxNoPush", "YES",
                                "-FluxServerURL", server.absoluteString, "-FluxDevToken", reader.token, "-FluxStage", spec]
        if controls { app.launchArguments += ["-FluxStageControls", "YES"] }
        app.launch()
        return app
    }

    private func require(_ element: XCUIElement, _ what: String, timeout: TimeInterval) throws {
        guard element.waitForExistence(timeout: timeout) else {
            XCTFail(what)
            throw Missing()
        }
    }

    private func gone(_ element: XCUIElement, _ what: String, timeout: TimeInterval = 5) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while element.exists {
            guard Date() < deadline else {
                XCTFail(what)
                throw Missing()
            }
            try await Task.sleep(for: .milliseconds(150))
        }
    }

    private struct Missing: Error {}

    private func keep(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
