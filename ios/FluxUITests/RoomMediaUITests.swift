import XCTest

/// A call's streams, music and soundboard between the phone and the desktop's side
/// (ios/scripts/roomtest.sh runs it, with its harness; without one it is skipped). The desktop's side
/// is the desktop app's own call encryption with the LiveKit JS client, in headless Chrome: dana
/// streams as the desktop's native stream does, finn's stream is keyed wrong, eve's is in clear,
/// mallory shares from outside the call, and the harness injects two identities a server could add.
/// The phone must show and play dana's stream and nothing of the others'; play, queue and control
/// the room's music in step with the server's timeline; and play and hear the soundboard. Nothing
/// plays: the app's call has no audio device (CallProbe.swift), its music and sounds play at volume
/// 0 (-FluxSilent), and Chrome is muted.
@MainActor
final class RoomMediaUITests: XCTestCase {
    private var harness: RoomHarness!
    private var app: XCUIApplication!

    func testStreamsMusicAndSoundsWithTheDesktop() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let address = environment["FLUX_ROOM_HARNESS"], let url = URL(string: address) else {
            throw XCTSkip("needs the room harness: ios/scripts/roomtest.sh")
        }
        let server = environment["FLUX_TEST_SERVER"] ?? "http://127.0.0.1:5280"
        var connected = RoomHarness(url: url)
        let setup = try await connected.setup()
        harness = connected
        let room = setup.roomId
        let (phone, dana, finn, eve, mallory) = (setup.ids["phone"]!, setup.ids["dana"]!, setup.ids["finn"]!, setup.ids["eve"]!, setup.ids["mallory"]!)

        app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxServerURL", server,
                                "-FluxDevToken", setup.phoneToken,
                                // The call with no audio device (and its report, which this test reads for the call's keys).
                                "-FluxCallProbe", url.appending(path: "voice").absoluteString,
                                "-FluxRoomProbe", url.appending(path: "phone").absoluteString,
                                "-FluxRoom", setup.roomName]
        app.launch()
        try require(app.buttons["join-\(room)"], "the room's sheet offers Join", timeout: 20)
        app.buttons["join-\(room)"].tap()
        try require(app.buttons["call-leave"], "the call bar shows", timeout: 10)
        for name in ["dana", "finn", "eve"] { try await harness.command(name, "join", channelId: room) }
        try await until("four in the call's group, the phone among them", timeout: 30) { s in
            (s.voice?["roster"] as? [[String: Any]] ?? []).count == 4 && s.voice?["e2ee"] as? String == "encrypted"
        }

        // MARK: Streams

        try await harness.command("dana", "share", channelId: room, kind: "stream")
        try await harness.command("finn", "share", channelId: room, kind: "badKey")
        try await harness.command("eve", "share", channelId: room, kind: "clear")
        try await harness.command("mallory", "share", channelId: room, kind: "outsider")
        try await harness.command("ghost", "share", channelId: room, kind: "injected")
        try await harness.command("phantom", "share", channelId: room, kind: "injected")
        try await until("the phone lists dana's stream, and only hers", timeout: 25) { s in
            s.sharers == [dana] && s.refused.contains(eve) && s.unreadable.contains(finn)
        }
        var state = try await harness.state()
        // Nothing of anyone else's plays or draws: never subscribed to, or a check that never opened.
        for publication in state.publications where !publication.identity.hasPrefix(dana) {
            XCTAssertFalse(publication.enabled, "\(publication.identity)'s \(publication.source) is never enabled")
            XCTAssertFalse(publication.opened, "\(publication.identity)'s \(publication.source) never decrypted")
            if publication.identity != finn {
                XCTAssertFalse(publication.subscribed, "\(publication.identity)'s \(publication.source) isn't even subscribed to")
            }
        }
        // (The injected two may already be gone: the server sweeps out anyone a call doesn't
        // entitle, after its first two minutes.)
        for identity in [mallory, eve] {
            XCTAssertTrue(state.publications.contains { $0.identity == identity }, "the phone saw \(identity)'s share arrive")
        }
        XCTAssertFalse(state.sharers.contains(mallory), "someone outside the call isn't listed")
        try require(app.descendants(matching: .any)["call-streaming"], "the call bar says dana is streaming", timeout: 5)
        XCTAssertTrue(state.cues.contains("streamStart"), "the desktop's cue for a stream starting: \(state.cues)")
        keep("room 1 call bar")

        // MARK: The stage

        // The call bar's faces open the Voice tab: dana's stream on the stage, decrypting there,
        // and everyone a strip of faces under it, hers with the screen mark.
        app.descendants(matching: .any)["call-faces"].tap()
        let onStage = app.descendants(matching: .any)["stage-stream"]
        try require(onStage, "dana's stream takes the stage", timeout: 10)
        XCTAssertEqual(onStage.label, "dana's screen")
        XCTAssertTrue(app.descendants(matching: .any)["stage-strip"].exists, "the faces are a strip under it")
        XCTAssertTrue(app.images["stage-sharing-\(dana)"].exists, "dana's face says she shares the stream on the stage")
        XCTAssertGreaterThan(app.buttons["stage-face-\(phone)"].frame.minY, onStage.frame.maxY, "under the stream")
        try await until("the stage shows dana's picture as she sends it", timeout: 25) { s in
            guard let w = s.watched, w["member"] as? String == dana, w["phase"] as? String == "playing" else { return false }
            return (w["frames"] as? Int ?? 0) > 30 && Self.isPattern(w["quarters"] as? [[Int]] ?? [])
        }
        try await until("and says so as the stage's stream", timeout: 10) { _ in onStage.value as? String == "Playing" }
        keep("room 1a the stage")
        // A tap shows it full screen over the sheet; closing that comes back to the stage, still
        // watching.
        onStage.tap()
        try require(app.descendants(matching: .any)["stream-viewer"], "the stage's stream full screen", timeout: 10)
        if !app.buttons["stream-close"].exists { app.descendants(matching: .any)["stream-video"].tap() }
        app.buttons["stream-close"].tap()
        try require(onStage, "back on the stage", timeout: 10)
        try await Task.sleep(for: .seconds(2))
        state = try await harness.state()
        XCTAssertEqual(state.watched?["member"] as? String, dana, "the stage still watches dana")
        XCTAssertEqual(state.watched?["phase"] as? String, "playing")
        keep("room 1b back on the stage")
        // Closing the sheet stops watching.
        app.buttons["room-panel-close"].tap()
        try await until("closed, the phone stops watching", timeout: 10) { $0.watched == nil }

        app.buttons["call-watch"].tap()
        try require(app.descendants(matching: .any)["stream-viewer"], "the viewer opens", timeout: 10)
        try await until("the phone decodes dana's picture as she sends it", timeout: 25) { s in
            guard let w = s.watched, w["member"] as? String == dana, w["phase"] as? String == "playing" else { return false }
            return (w["frames"] as? Int ?? 0) > 30 && Self.isPattern(w["quarters"] as? [[Int]] ?? [])
                && w["width"] as? Int == 1280 && w["height"] as? Int == 720 && (w["fps"] as? Int ?? 0) >= 10
        }
        try await until("and hears her stream's sound", timeout: 15) { $0.streamTone(784) > 0.6 }
        // The codec, from the receiver's stats, read once a second.
        try await until("the phone says the stream is H.264", timeout: 10) { $0.watched?["codec"] as? String == "H.264" }
        state = try await harness.state()
        try await until("the desktop sees the phone watching dana") { s in
            (s.peer("dana")?["attributes"] as? [String: [String: String]])?[phone]?["flux.watching"] == dana
        }
        XCTAssertTrue(state.cues.contains("watchStart"), "and for opening someone's stream: \(state.cues)")
        if !app.buttons["stream-close"].exists { app.descendants(matching: .any)["stream-video"].tap() }
        keep("room 2 stream")

        // A hostile server forces the phone onto every share it left alone: eve's and mallory's in
        // clear, and the two injected identities. Nothing of them reaches the screen or the speaker.
        try await harness.command("dana", "inject")
        try await Task.sleep(for: .seconds(4))
        state = try await harness.state()
        XCTAssertLessThan(state.mixTone(440), 0.1, "no other share's sound reaches the speaker: \(state.mix)")
        XCTAssertGreaterThan(state.mixTone(784), 0.6, "dana's does: \(state.mix)")
        for publication in state.publications where !publication.identity.hasPrefix(dana) {
            XCTAssertFalse(publication.enabled, "\(publication.identity)'s \(publication.source) stays off after the injection")
            XCTAssertFalse(publication.opened, "\(publication.identity)'s \(publication.source) never decrypted")
        }
        XCTAssertTrue(Self.isPattern(state.watched?["quarters"] as? [[Int]] ?? []), "the picture is still dana's")

        // The keys change (finn leaves): the stream keeps decrypting.
        let epoch = state.voice?["epoch"] as? Int ?? 0
        let frames = state.watched?["frames"] as? Int ?? 0
        try await harness.command("finn", "leave")
        try await until("the call's keys change", timeout: 15) { ($0.voice?["epoch"] as? Int ?? 0) > epoch }
        try await Task.sleep(for: .seconds(3))
        try await until("dana's stream decrypts under the new keys") { s in
            (s.watched?["frames"] as? Int ?? 0) > frames + 30 && Self.isPattern(s.watched?["quarters"] as? [[Int]] ?? [])
        }

        // Full screen: the phone turns, and the picture with it.
        XCUIDevice.shared.orientation = .landscapeLeft
        try await Task.sleep(for: .seconds(2))
        let window = app.windows.firstMatch.frame
        XCTAssertGreaterThan(window.width, window.height, "the stream turns to landscape")
        try await until("and lays itself out across it") { s in
            let size = s.phone?["viewerSize"] as? [Double] ?? []
            return size.count == 2 && size[0] > size[1] * 1.5
        }
        app.descendants(matching: .any)["stream-video"].tap()
        try await Task.sleep(for: .milliseconds(600))
        keep("room 3 stream landscape")
        XCUIDevice.shared.orientation = .portrait
        try await Task.sleep(for: .seconds(1.5))
        if !app.buttons["stream-close"].exists { app.descendants(matching: .any)["stream-video"].tap() }
        app.buttons["stream-close"].tap()
        try await until("closed, the phone stops watching") { s in
            // An empty attribute is no attribute to LiveKit: either way, watching nobody.
            let watching = (s.peer("dana")?["attributes"] as? [String: [String: String]])?[phone]?["flux.watching"]
            return s.watched == nil && (watching ?? "").isEmpty
        }
        try await until("the desktop's cue for closing it") { $0.cues.last == "watchStop" }
        let portrait = app.windows.firstMatch.frame
        XCTAssertLessThan(portrait.width, portrait.height, "back in portrait")

        app.buttons["call-streams"].tap()
        try require(app.descendants(matching: .any)["watch-\(dana)"], "the streams tab lists dana", timeout: 10)
        XCTAssertTrue(app.descendants(matching: .any)["streams-unseen"].exists, "and says why the others aren't shown")
        XCTAssertFalse(app.descendants(matching: .any)["watch-\(eve)"].exists)
        XCTAssertFalse(app.descendants(matching: .any)["watch-\(finn)"].exists)
        keep("room 4 streams")

        // MARK: Music

        app.buttons["room-tab-music"].tap()
        let search = app.textFields["music-search"]
        try require(search, "the music has its search", timeout: 5)
        search.tap()
        search.typeText("tone")
        let playA = app.buttons["play-library-trk-a"]
        try require(playA, "the library finds the track", timeout: 15)
        playA.tap()
        try await untilServer("the room plays Harbor Lights", timeout: 30) { music in
            (music["current"] as? [String: Any])?.title == "Harbor Lights" && (music["current"] as? [String: Any])?["startedAt"] is Int
        }
        try await until("the phone plays it in step with the room", timeout: 30) { s in
            guard let p = s.player, let drift = s.drift, p["paused"] as? Bool == false else { return false }
            return abs(drift) < 60 && s.musicTone(330) > 0.6
        }
        state = try await harness.state()
        XCTAssertLessThan(abs(state.clockOffset ?? 99), 25, "the phone's clock reads the server's (the same Mac's)")
        var worst = 0.0
        for _ in 0..<12 {
            try await Task.sleep(for: .milliseconds(500))
            if let drift = try await harness.state().drift { worst = max(worst, abs(drift)) }
        }
        XCTAssertLessThan(worst, 80, "it stays in step: at most \(Int(worst)) ms off over 6 s")

        // Queue one from the phone, one from the desktop.
        app.buttons["add-library-trk-b"].tap()
        try await untilServer("the phone's addition is queued") { music in (music["queue"] as? [[String: Any]])?.map(\.title) == ["Second Tone"] }
        _ = try await harness.rest("dana", "POST", "/api/music/rooms/\(room)/queue", ["source": "library", "id": "trk-c", "playNow": false])
        let queued = try await harness.serverMusic(room)
        let third = try XCTUnwrap((queued["queue"] as? [[String: Any]])?.last?["id"] as? String)
        try require(app.descendants(matching: .any)["queue-\(third)"], "dana's addition shows in the phone's queue", timeout: 10)
        XCTAssertTrue(app.staticTexts["Other Band · added by dana"].exists, "with who added it")

        // Pause from the phone; the desktop resumes.
        app.buttons["music-play"].tap()
        try await untilServer("the phone's pause reaches the room") { music in
            let current = music["current"] as? [String: Any]
            return current?["startedAt"] is NSNull && (current?["toggled"] as? [String: Any])?["paused"] as? Bool == true
        }
        try await until("the phone's player pauses") { $0.player?["paused"] as? Bool == true }
        try require(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'paused by you'")).firstMatch, "the credits say who paused", timeout: 5)
        _ = try await harness.rest("dana", "POST", "/api/music/rooms/\(room)/control", ["action": "play"])
        try await until("dana's resume plays on the phone, in step", timeout: 15) { s in
            s.player?["paused"] as? Bool == false && abs(s.drift ?? 999) < 60 && s.musicTone(330) > 0.6
        }
        try require(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'resumed by dana'")).firstMatch, "and says dana resumed it", timeout: 5)
        keep("room 5 music")

        // Skip, then take the last one out.
        app.buttons["music-skip"].tap()
        try await untilServer("the phone's skip moves the room on", timeout: 20) { ($0["current"] as? [String: Any])?.title == "Second Tone" }
        try await until("the phone plays the next track", timeout: 25) { s in s.musicTone(392) > 0.6 && abs(s.drift ?? 999) < 60 }
        reveal(app.buttons["remove-\(third)"]).tap()
        try await untilServer("the phone's removal empties the queue") { ($0["queue"] as? [[String: Any]])?.isEmpty == true }

        // YouTube: AAC in MP4 plays; Opus in WebM, which AVFoundation can't open, says so.
        if app.buttons["Clear search"].exists { app.buttons["Clear search"].tap() }
        search.tap()
        search.typeText("song")
        let playVideo = app.buttons["play-youtube-phonesongm4"]
        try require(playVideo, "YouTube finds the video", timeout: 20)
        reveal(playVideo).tap()
        try await untilServer("the room plays it once it is fetched", timeout: 40) { music in
            let current = music["current"] as? [String: Any]
            return current?.title == "Phone Song" && current?["startedAt"] is Int
        }
        try await until("the phone plays YouTube's AAC", timeout: 30) { s in s.musicTone(659) > 0.6 && abs(s.drift ?? 999) < 80 }
        reveal(app.buttons["play-youtube-websongwebm"]).tap()
        try await untilServer("then the WebM one", timeout: 40) { ($0["current"] as? [String: Any])?.title == "Web Song" }
        try require(app.descendants(matching: .any)["music-unplayable"], "the phone says it can't play WebM", timeout: 30)

        // MARK: Sounds

        app.buttons["room-tab-sounds"].tap()
        let horn = app.buttons["sound-by-dana-Airhorn"]
        try require(horn, "dana's sound is on the soundboard", timeout: 10)
        keep("room 6 sounds")
        horn.tap()
        try await until("the phone's tap plays it for the room") { s in
            ((s.peer("dana")?["sounds"] as? [[String: Any]]) ?? []).contains { $0["username"] as? String == "phone" }
        }
        try await harness.command("dana", "sound", soundId: setup.soundId)
        try await until("dana's sound reaches the phone") { s in s.heardSounds.contains { $0["by"] as? String == "dana" } }

        app.buttons["room-panel-close"].tap()

        // The track on the call bar, and the room's sheet with its stream and track.
        try await harness.command("dana", "unshare")
        _ = try await harness.rest("dana", "POST", "/api/music/rooms/\(room)/queue", ["source": "library", "id": "trk-c", "playNow": true])
        try require(app.descendants(matching: .any)["call-now-playing"], "the call bar shows the room's track", timeout: 30)
        try await harness.command("dana", "share", channelId: room, kind: "stream")
        try await until("dana streams again", timeout: 25) { $0.sharers == [dana] }
        try await until("the track plays", timeout: 25) { $0.musicTone(523) > 0.6 }
        keep("room 7 call bar music")
        app.buttons["live-\(setup.roomName)"].tap()
        try require(app.descendants(matching: .any)["watch-\(dana)"], "the room's sheet lists dana's stream", timeout: 10)
        try await Task.sleep(for: .milliseconds(600))
        keep("room 8 room sheet")
        app.swipeDown(velocity: .fast)
        app.buttons["call-leave"].tap()
        for peer in ["dana", "eve", "mallory", "ghost", "phantom"] { try? await harness.command(peer, "leave") }
    }

    // MARK: Helpers

    /// Red, green, blue and white quarters, within what H.264 and the conversion leave of them.
    static func isPattern(_ quarters: [[Int]]) -> Bool {
        guard quarters.count == 4 else { return false }
        let expected = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255]]
        return zip(quarters, expected).allSatisfy { got, want in zip(got, want).allSatisfy { abs($0 - $1) < 60 } }
    }

    private func until(_ what: String, timeout: TimeInterval = 20, _ condition: (RoomHarness.State) -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        var last: RoomHarness.State?
        while Date() < deadline {
            let state = try await harness.state()
            last = state
            if condition(state) { return }
            try await Task.sleep(for: .milliseconds(250))
        }
        XCTFail("timed out: \(what)\n\(last?.summary ?? "no state")")
        throw Missing()
    }

    /// Until the server's own state of the room's music says so (as dana reads it).
    private func untilServer(_ what: String, timeout: TimeInterval = 15, _ condition: ([String: Any]) -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        var last: [String: Any] = [:]
        while Date() < deadline {
            last = try await harness.serverMusic(harness.roomId)
            if condition(last) { return }
            try await Task.sleep(for: .milliseconds(250))
        }
        XCTFail("timed out: \(what)\n\(last)")
        throw Missing()
    }

    /// Scrolls the panel until `element` can be tapped (and the keyboard is out of its way).
    @discardableResult
    private func reveal(_ element: XCUIElement) -> XCUIElement {
        // A row cut off by the sheet's bottom edge still counts as hittable, and a tap there lands
        // on the edge rather than the button: it is scrolled clear of the bottom 60 points, and
        // left to settle, since a tap while the list still glides only stops it.
        let bottom = app.windows.firstMatch.frame.maxY - 60
        for _ in 0..<5 where !element.isHittable || element.frame.maxY > bottom {
            app.swipeUp()
            Thread.sleep(forTimeInterval: 0.6)
        }
        return element
    }

    private func require(_ element: XCUIElement, _ what: String, timeout: TimeInterval) throws {
        guard element.waitForExistence(timeout: timeout) else {
            XCTFail(what)
            keep("failed: \(what)")
            throw Missing()
        }
    }

    private struct Missing: Error {}

    private func keep(_ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
        // And the simulator's own picture of its screen, which shows a turned screen as it is.
        if let udid = ProcessInfo.processInfo.environment["SIMULATOR_UDID"] {
            var request = URLRequest(url: harness.url.appending(path: "snap"), timeoutInterval: 20)
            request.httpMethod = "POST"
            request.httpBody = try? JSONSerialization.data(withJSONObject: ["udid": udid, "name": name.replacingOccurrences(of: " ", with: "-")])
            let done = DispatchSemaphore(value: 0)
            URLSession.shared.dataTask(with: request) { _, _, _ in done.signal() }.resume()
            _ = done.wait(timeout: .now() + 20)
        }
    }
}

private extension Dictionary where Key == String, Value == Any {
    var title: String? { (self["entry"] as? [String: Any])?["title"] as? String ?? self["title"] as? String }
}

/// The room harness's side of the test (ios/scripts/room-interop/harness.mjs).
struct RoomHarness {
    let url: URL
    var roomId = ""

    struct Setup {
        let roomId: String
        let roomName: String
        let phoneToken: String
        let soundId: String
        let ids: [String: String]
    }

    struct Publication {
        let identity: String
        let source: String
        let subscribed: Bool
        let opened: Bool
        let enabled: Bool
    }

    /// What each side last said.
    struct State {
        let phone: [String: Any]?
        let voice: [String: Any]?
        let peers: [String: [String: Any]]

        func peer(_ name: String) -> [String: Any]? { peers[name] }
        private var screen: [String: Any]? { phone?["screen"] as? [String: Any] }
        private var music: [String: Any]? { phone?["music"] as? [String: Any] }

        var sharers: [String] { (screen?["sharers"] as? [[String: Any]] ?? []).compactMap { $0["member"] as? String } }
        var refused: [String] { screen?["refused"] as? [String] ?? [] }
        var unreadable: [String] { screen?["unreadable"] as? [String] ?? [] }
        var watched: [String: Any]? { screen?["watched"] as? [String: Any] }
        var publications: [Publication] {
            (screen?["publications"] as? [[String: Any]] ?? []).map {
                Publication(identity: $0["identity"] as? String ?? "", source: $0["source"] as? String ?? "",
                            subscribed: $0["subscribed"] as? Bool ?? false, opened: $0["opened"] as? Bool ?? false,
                            enabled: $0["enabled"] as? Bool ?? false)
            }
        }
        var player: [String: Any]? { music?["player"] as? [String: Any] }
        var clockOffset: Double? { music?["clockOffsetMs"] as? Double }
        /// How far the phone's player is ahead of the room's timeline, in ms.
        var drift: Double? {
            guard let media = player?["mediaMs"] as? Double, let room = player?["roomMs"] as? Double else { return nil }
            return media - room
        }
        /// The interface cues the phone played (or, silent, would have).
        var cues: [String] { phone?["cues"] as? [String] ?? [] }
        var heardSounds: [[String: Any]] { (phone?["sounds"] as? [String: Any])?["heard"] as? [[String: Any]] ?? [] }

        func musicTone(_ hertz: Int) -> Double {
            let heard = player?["heard"] as? [String: Any]
            guard (heard?["rms"] as? Double ?? 0) > 0.05 else { return 0 }
            return (heard?["tones"] as? [String: Double])?[String(hertz)] ?? 0
        }

        /// The speaker's mix of every remote track.
        var mix: [String: Any] { screen?["mix"] as? [String: Any] ?? [:] }

        func mixTone(_ hertz: Int) -> Double {
            guard (mix["rms"] as? Double ?? 0) > 0.01 else { return 0 }
            return (mix["tones"] as? [String: Double])?[String(hertz)] ?? 0
        }

        func streamTone(_ hertz: Int) -> Double {
            let heard = (screen?["audio"] as? [String: Any])?["heard"] as? [String: Any]
            guard (heard?["rms"] as? Double ?? 0) > 0.05 else { return 0 }
            return (heard?["tones"] as? [String: Double])?[String(hertz)] ?? 0
        }

        var summary: String {
            let streams = "sharers \(sharers) refused \(refused) unreadable \(unreadable) watched \(watched ?? [:])"
            return "phone: \(streams)\nplayer: \(player ?? [:]) offset \(clockOffset ?? .nan)\npublications: \(publications.map { "\($0.identity) \($0.source) sub \($0.subscribed) open \($0.opened) on \($0.enabled)" })\nvoice: e2ee \(voice?["e2ee"] ?? "-") epoch \(voice?["epoch"] ?? "-")"
        }
    }

    init(url: URL) {
        self.url = url
    }

    mutating func setup() async throws -> Setup {
        let json = try await get("setup")
        let room = json["room"] as? [String: Any] ?? [:]
        let people = json["people"] as? [String: [String: Any]] ?? [:]
        roomId = room["id"] as? String ?? ""
        return Setup(roomId: roomId, roomName: room["name"] as? String ?? "", phoneToken: json["phoneToken"] as? String ?? "",
                     soundId: (json["sound"] as? [String: Any])?["id"] as? String ?? "",
                     ids: people.compactMapValues { $0["userId"] as? String })
    }

    func state() async throws -> State {
        let json = try await get("state")
        var phone = json["phone"] as? [String: Any]
        if let at = json["phoneAt"] as? Double, let now = json["now"] as? Double, now - at > 3000 { phone = nil }
        return State(phone: phone, voice: json["voice"] as? [String: Any], peers: json["peers"] as? [String: [String: Any]] ?? [:])
    }

    func command(_ peer: String, _ action: String, channelId: String? = nil, kind: String? = nil, soundId: String? = nil) async throws {
        var body: [String: Any] = ["peer": peer, "action": action]
        if let channelId { body["channelId"] = channelId }
        if let kind { body["kind"] = kind }
        if let soundId { body["soundId"] = soundId }
        let (data, response) = try await post("command", body, timeout: 50)
        if (response as? HTTPURLResponse)?.statusCode != 200 {
            XCTFail("\(peer) \(action): \(String(decoding: data, as: UTF8.self))")
        }
    }

    /// REST as one of the harness's people.
    func rest(_ peer: String, _ method: String, _ path: String, _ body: [String: Any]? = nil) async throws -> Any? {
        var payload: [String: Any] = ["peer": peer, "method": method, "path": path]
        if let body { payload["body"] = body }
        let (data, _) = try await post("as", payload, timeout: 30)
        let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        if let error = json?["error"] as? String { XCTFail("\(method) \(path) as \(peer): \(error)") }
        return json?["answer"]
    }

    /// The room's music as the server says it (dana asking).
    func serverMusic(_ room: String) async throws -> [String: Any] {
        try await rest("dana", "GET", "/api/music/rooms/\(room)") as? [String: Any] ?? [:]
    }

    private func post(_ path: String, _ body: [String: Any], timeout: TimeInterval) async throws -> (Data, URLResponse) {
        var request = URLRequest(url: url.appending(path: path), timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        return try await URLSession.shared.data(for: request)
    }

    private func get(_ path: String) async throws -> [String: Any] {
        let (data, _) = try await URLSession.shared.data(from: url.appending(path: path))
        return try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
    }
}
