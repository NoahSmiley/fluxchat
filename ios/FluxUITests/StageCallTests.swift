import FluxProtocol
import XCTest

/// The call's stage in a real call, with the voice test's harness (ios/scripts/voicetest.sh; without
/// it this is skipped): the call bar's faces open the room's Voice tab, where dana and finn (the
/// desktop's side) are faces at the headcount's size; dana muting her microphone and a moderator
/// muting finn show as their marks, yours in red; a tap on dana's face is her volume, and turning it
/// down turns down what the phone plays of her; her name opens her card, your own face yours, and a
/// long press on her face her menu.
extension VoiceCallTests {
    func testTheCallsStage() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let address = environment["FLUX_VOICE_HARNESS"], let url = URL(string: address) else {
            throw XCTSkip("needs the voice harness: ios/scripts/voicetest.sh")
        }
        let server = URL(string: environment["FLUX_TEST_SERVER"] ?? "http://127.0.0.1:5270")!
        let harness = Harness(url: url)
        let setup = try await harness.setup()
        guard setup.phase == "default" else { throw XCTSkip("for the server with its own settings (voicetest.sh's first phase)") }
        let (phone, dana, finn) = (setup.ids["phone"]!, setup.ids["dana"]!, setup.ids["finn"]!)
        // A room of its own: the phase's room is locked by the first test.
        let api = APIClient(baseURL: server, token: setup.phoneToken)
        let servers = try await api.servers()
        let community = try XCTUnwrap(servers.first)
        let room = try await api.createRoom(serverId: community.id, name: "Stage")

        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxServerURL", setup.phoneServer,
                                "-FluxDevToken", setup.phoneToken, "-FluxCallProbe", url.appending(path: "phone").absoluteString,
                                "-FluxCallTone", "660", "-FluxNoPush", "YES"]
        // dana first, so the room is live: then it's listed in Home's channel menu, whose row's Join
        // the phone takes (an empty room isn't listed).
        try await harness.command("dana", "join", room.id)
        app.launch()
        let menu = app.buttons["channel-menu"]
        try stageRequire(menu, "Home's channel bar", timeout: 20)
        menu.tap()
        let join = app.buttons["join-\(room.id)"]
        try stageRequire(join, "the room's Join in the menu", timeout: 10)
        join.tap()
        try await stageUntil(harness, "the phone is in the room's call", timeout: 30) { $0.phone?.phase == "connected" && $0.phone?.e2ee == "encrypted" }
        if app.descendants(matching: .any)["channel-switcher"].exists { menu.tap() }
        try await harness.command("finn", "join", room.id)
        try await stageUntil(harness, "three in the call, each heard", timeout: 30) { s in
            guard let p = s.phone else { return false }
            return p.roster.count == 3 && p.hears(dana, 440) && p.hears(finn, 880)
        }

        // The call bar's faces open the Voice tab: three faces at 96.
        let faces = app.descendants(matching: .any)["call-faces"]
        try stageRequire(faces, "the call bar's faces", timeout: 10)
        faces.tap()
        let danaFace = app.buttons["stage-face-\(dana)"]
        try stageRequire(danaFace, "the Voice tab shows dana", timeout: 10)
        XCTAssertTrue(app.buttons["room-tab-voice"].isSelected, "on the Voice tab")
        for id in [phone, dana, finn] {
            XCTAssertEqual(app.buttons["stage-face-\(id)"].frame.width, 96, accuracy: 0.5, "three people: 96")
        }
        XCTAssertEqual(app.buttons["stage-face-\(phone)"].label, "phone's profile", "your own face is your card")
        XCTAssertEqual(danaFace.label, "Volume for dana", "dana's face is her volume")
        XCTAssertEqual(app.staticTexts["room-panel-count"].label, "3 people")
        stageKeep(app, "stage 1 three")

        // dana mutes: a gray mark; finn muted by a moderator: says so.
        try await harness.command("dana", "mute", nil)
        let danaMark = app.images["stage-state-\(dana)"]
        try stageRequire(danaMark, "dana's mute shows", timeout: 10)
        XCTAssertEqual(danaMark.label, "Muted")
        try await harness.command("dana", "moderate", nil, userId: finn, extra: ["muted": true])
        let finnMark = app.images["stage-state-\(finn)"]
        try stageRequire(finnMark, "finn's moderated mute shows", timeout: 10)
        XCTAssertEqual(finnMark.label, "Muted by a moderator")
        stageKeep(app, "stage 2 marks")
        try await harness.command("dana", "unmute", nil)
        try await stageGone(danaMark, "dana's mark goes as she unmutes")
        // The moderator lifts it: no longer theirs. (The server took finn's microphone away, which
        // the desktop's app publishes again; the page's peer doesn't, so he stays muted.)
        try await harness.command("dana", "moderate", nil, userId: finn, extra: ["muted": false])
        try await stageUntilShown("finn's mark no longer says a moderator did it") { !finnMark.exists || finnMark.label == "Muted" }

        // A tap on dana's face: her volume, under her name. Turned down, the phone plays her lower.
        danaFace.tap()
        let card = app.descendants(matching: .any)["stage-volume"]
        try stageRequire(card, "dana's volume opens", timeout: 5)
        let slider = app.sliders["stage-volume-slider"]
        XCTAssertEqual(slider.value as? String, "100%")
        slider.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            .press(forDuration: 0.1, thenDragTo: slider.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.5)))
        let figure = app.staticTexts["stage-volume-\(dana)"]
        try stageRequire(figure, "her volume shows beside her name", timeout: 5)
        let percent = Double(figure.label.dropLast()) ?? 100
        XCTAssertLessThan(percent, 100, "turned down: \(figure.label)")
        try await stageUntil(harness, "the phone plays dana at \(figure.label)") { s in
            s.phone?.tracks.contains { track in
                guard track["identity"] as? String == dana, let volume = track["volume"] as? Double else { return false }
                return abs(volume - percent / 100) < 0.011
            } == true
        }
        stageKeep(app, "stage 3 volume")
        app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.86)).tap()
        try await stageGone(card, "the volume closes")

        // Her name opens her card; your own face, yours.
        app.buttons["stage-name-\(dana)"].tap()
        let profile = app.descendants(matching: .any)["profile-sheet"]
        try stageRequire(profile, "dana's name opens her card", timeout: 5)
        XCTAssertTrue(profile.staticTexts["dana"].exists, "her card")
        stageKeep(app, "stage 4 her card")
        profile.swipeDown(velocity: .fast)
        try await stageGone(profile, "her card closes")
        app.buttons["stage-face-\(phone)"].tap()
        try stageRequire(profile, "your own face opens your card", timeout: 5)
        XCTAssertTrue(profile.staticTexts["phone"].exists, "your card")
        profile.swipeDown(velocity: .fast)
        try await stageGone(profile, "your card closes")

        // A long press on her face: her menu, as a long press on anyone in the app.
        danaFace.press(forDuration: 1.0)
        let view = app.buttons["View profile"]
        try stageRequire(view, "the long press offers her menu", timeout: 5)
        stageKeep(app, "stage 5 her menu")
        view.tap()
        try stageRequire(profile, "View profile opens her card", timeout: 5)
        profile.swipeDown(velocity: .fast)
        try await stageGone(profile, "and it closes")

        // Your own mute is red on your face (the bar's Mute, the sheet closed for it).
        app.buttons["room-panel-close"].tap()
        let mute = app.buttons["call-mute"]
        try stageRequire(mute, "the call bar", timeout: 5)
        try await Task.sleep(for: .milliseconds(600))
        mute.tap()
        faces.tap()
        let mine = app.images["stage-state-\(phone)"]
        try stageRequire(mine, "your mute shows on your face", timeout: 10)
        XCTAssertEqual(mine.label, "Muted")
        stageKeep(app, "stage 6 your mute")
        app.buttons["room-panel-close"].tap()
        try await Task.sleep(for: .milliseconds(600))
        mute.tap()

        // The room's sheet, from Home's live chip: the same faces on its stage, dana's her volume.
        let chip = app.buttons["live-\(room.name)"]
        try stageRequire(chip, "Home's channel bar shows the room live", timeout: 5)
        chip.tap()
        let sheet = app.descendants(matching: .any)["room-sheet"]
        try stageRequire(sheet, "the room's sheet", timeout: 5)
        try stageRequire(sheet.buttons["stage-face-\(dana)"], "dana on the sheet's stage", timeout: 5)
        // Once the sheet has risen.
        try await Task.sleep(for: .milliseconds(800))
        stageKeep(app, "stage 7 the room's sheet")
        XCTAssertEqual(sheet.buttons["stage-face-\(dana)"].label, "Volume for dana")
        // 96, as the system draws a sheet of part of the screen's height: a little smaller.
        let sizes = [phone, dana, finn].map { sheet.buttons["stage-face-\($0)"].frame.width }
        XCTAssertEqual(Set(sizes.map { $0.rounded() }).count, 1, "one size: \(sizes)")
        XCTAssertTrue((88...96.5).contains(sizes[0]), "three: 96 (\(sizes[0]) as drawn)")
        sheet.swipeDown(velocity: .fast)
        try await stageGone(sheet, "the sheet closes")

        // Everyone leaves.
        try await harness.command("finn", "leave", nil)
        try await stageUntil(harness, "finn is out") { $0.phone?.roster.count == 2 }
        app.buttons["call-leave"].tap()
        try await harness.command("dana", "leave", nil)
        try await stageUntil(harness, "the call is over") { $0.phone?.phase == "idle" }
    }

    // MARK: Helpers (VoiceCallTests' own are its file's)

    private func stageUntil(_ harness: Harness, _ what: String, timeout: TimeInterval = 20, _ condition: (Harness.State) -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        var last: Harness.State?
        while Date() < deadline {
            let state = try await harness.state()
            last = state
            if condition(state) { return }
            try await Task.sleep(for: .milliseconds(250))
        }
        XCTFail("timed out: \(what)\n\(last?.summary ?? "no state")")
        throw StageTestMissing()
    }

    private func stageUntilShown(_ what: String, timeout: TimeInterval = 10, _ condition: () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() {
            guard Date() < deadline else {
                XCTFail(what)
                throw StageTestMissing()
            }
            try await Task.sleep(for: .milliseconds(200))
        }
    }

    private func stageRequire(_ element: XCUIElement, _ what: String, timeout: TimeInterval) throws {
        guard element.waitForExistence(timeout: timeout) else {
            XCTFail(what)
            throw StageTestMissing()
        }
    }

    private func stageGone(_ element: XCUIElement, _ what: String, timeout: TimeInterval = 10) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while element.exists {
            guard Date() < deadline else {
                XCTFail(what)
                throw StageTestMissing()
            }
            try await Task.sleep(for: .milliseconds(200))
        }
    }

    private func stageKeep(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}

private struct StageTestMissing: Error {}
