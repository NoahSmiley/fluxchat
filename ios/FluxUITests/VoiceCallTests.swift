import XCTest

/// A call between the phone and the desktop's side, end to end encrypted both ways
/// (ios/scripts/voicetest.sh runs it, with its harness; without one it is skipped). The desktop's
/// side is the desktop app's own call encryption with the LiveKit JS client, in headless Chrome:
/// dana and finn are in the call, eve is in the LiveKit room with keys of her own, mallory with
/// none, and a ghost the server hides from everyone. Each sends a tone of its own (dana 440 Hz,
/// mallory 550, the phone 660, the ghost 770, finn 880), and each side reports what it decodes
/// from whom; the phone also reports what reaches its speaker (the mix after each track's volume)
/// and its encoder. The harness also plays a server that turns on the call: it subscribes the
/// phone to mallory's and the ghost's microphones. Nothing plays: the app's call has no audio
/// device (CallProbe.swift) and Chrome is muted.
@MainActor
final class VoiceCallTests: XCTestCase {
    private var harness: Harness!

    func testACallWithTheDesktopIsEncryptedBothWays() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let address = environment["FLUX_VOICE_HARNESS"], let url = URL(string: address) else {
            throw XCTSkip("needs the voice harness: ios/scripts/voicetest.sh")
        }
        let server = environment["FLUX_TEST_SERVER"] ?? "http://127.0.0.1:5270"
        harness = Harness(url: url)
        let setup = try await harness.setup()
        guard setup.phase == "default" else { throw XCTSkip("for the server with its own settings (voicetest.sh's first phase)") }
        let room = setup.roomId
        let (phone, dana, finn, mallory) = (setup.ids["phone"]!, setup.ids["dana"]!, setup.ids["finn"]!, setup.ids["mallory"]!)

        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxServerURL", server,
                                "-FluxDevToken", setup.phoneToken, "-FluxCallProbe", url.appending(path: "phone").absoluteString,
                                "-FluxCallTone", "660", "-FluxRoom", setup.roomName]
        app.launch()

        // The phone first, from the room's sheet: it makes the call's group alone (epoch 0).
        let join = app.buttons["join-\(room)"]
        try require(join, "the room's sheet offers Join", timeout: 20)
        join.tap()
        try require(app.buttons["call-leave"], "the call bar shows", timeout: 10)
        try await until("the phone's call is encrypted on its own") { $0.phone?.e2ee == "encrypted" && $0.phone?.epoch == 0 }
        // Its microphone reaches the encoder only once its publication is checked encrypted and it
        // has a key of the group.
        try await until("the microphone's source opens, and the tone goes to the encoder") { s in
            guard let p = s.phone else { return false }
            return p.micSourceOpen && p.canSend && Harness.Side.has(p.capture, 660)
        }
        keep(app, "1 alone in the call")

        // dana, the desktop, joins: the phone commits her add and welcomes her.
        try await harness.command("dana", "join", room)
        try await until("the phone and dana share an epoch and a call code") { s in
            guard let p = s.phone, let d = s.peer("dana") else { return false }
            return p.e2ee == "encrypted" && d.e2ee == "encrypted" && p.epoch == 1 && d.epoch == 1 && p.callCode != nil && p.callCode == d.callCode
        }
        try await expectRosters(["phone", "dana"])
        try await until("each hears the other's tone, dana's at the phone's speaker") { s in
            s.phone?.hears(dana, 440) == true && s.phone?.speaker(440) == true && s.peer("dana")?.hears(phone, 660) == true
        }
        try require(app.descendants(matching: .any)["call-face-\(dana)"], "dana's face is on the bar", timeout: 10)
        XCTAssertTrue(app.otherElements["live-\(setup.roomName)"].exists || app.buttons["live-\(setup.roomName)"].exists,
                      "Home lists the room live")
        XCTAssertFalse(app.buttons["join-\(room)"].exists, "no Join for the room you're in")
        keep(app, "2 with dana")

        // The room's name opens the call's code and who can hear it, the same as dana's.
        app.buttons["call-room"].tap()
        let code = app.descendants(matching: .any)["call-code"]
        try require(code, "the call's details show its code", timeout: 5)
        let danaCode = try await harness.state().peer("dana")?.callCode
        XCTAssertEqual(code.label, danaCode, "the phone shows the code dana has")
        XCTAssertTrue(app.descendants(matching: .any)["call-holder-\(dana)"].exists, "dana is among who can hear the call")
        XCTAssertFalse(app.descendants(matching: .any)["call-alert"].exists, "nobody hidden holds the keys")
        keep(app, "2a the call's code")
        app.buttons["call-details-done"].tap()

        // In a conversation the bar hangs under its header.
        app.buttons["channel-general"].tap()
        try require(app.buttons["back"], "general opens", timeout: 10)
        XCTAssertTrue(app.buttons["call-leave"].waitForExistence(timeout: 5), "the call bar is under the conversation's header")
        XCTAssertLessThan(app.buttons["call-mute"].frame.minY, app.frame.midY, "at the top, under the header")
        keep(app, "2b in a conversation")
        app.buttons["back"].tap()
        try require(app.buttons["live-\(setup.roomName)"], "back on Home", timeout: 10)

        // In the LiveKit room without the call's keys: eve with keys of her own, mallory with none,
        // sending in clear, and the ghost, hidden by the server, sending in clear.
        try await harness.command("eve", "join", room)
        try await harness.command("mallory", "join", room)
        try await harness.command("ghost", "join", room)
        try await until("the eavesdroppers have the call's audio arriving", timeout: 15) { s in
            guard let e = s.peer("eve"), let m = s.peer("mallory") else { return false }
            return e.heard[phone] != nil && e.heard[dana] != nil && m.heard[phone] != nil && m.heard[dana] != nil
        }
        try await Task.sleep(for: .seconds(3))
        var state = try await harness.state()
        for (name, peer) in [("eve", state.peer("eve")!), ("mallory", state.peer("mallory")!)] {
            XCTAssertFalse(peer.hasTone(phone, 660), "\(name) can't hear the phone: \(peer.heard[phone] ?? [:])")
            XCTAssertFalse(peer.hasTone(dana, 440), "\(name) can't hear dana: \(peer.heard[dana] ?? [:])")
        }
        XCTAssertNil(state.phone!.heard[mallory], "the phone doesn't take mallory's microphone of its own accord")
        XCTAssertTrue(state.phone!.unheard.contains(mallory), "the phone knows mallory can't be heard")
        XCTAssertFalse(state.phone!.unheard.contains(dana))

        // The server turns: it sends the phone mallory's microphone (marked unencrypted) and the
        // ghost's (a stream the phone's SDK can't map to anyone), whatever the phone asked for.
        try await harness.command("dana", "inject", room)
        try await Task.sleep(for: .seconds(5))
        state = try await harness.state()
        let p = state.phone!
        XCTAssertFalse(p.speakerHasAny(550), "mallory's clear microphone never reaches the speaker: \(p.output)")
        XCTAssertFalse(p.speakerHasAny(770), "nor the ghost's stream nobody can map: \(p.output)")
        XCTAssertTrue(p.speaker(440), "dana is still heard: \(p.output)")
        XCTAssertFalse(p.playing.contains(mallory), "mallory isn't played")
        XCTAssertEqual(p.epoch, 1, "nobody joined the call's group")
        XCTAssertTrue(state.peer("dana")!.hears(phone, 660), "and dana still hears the phone")
        keep(app, "3 eavesdroppers and injection")

        // finn joins, then leaves: the keys change twice, and the call keeps sounding through both.
        try await harness.command("finn", "join", room)
        try await until("three in the group, one code") { s in
            guard let p = s.phone, let d = s.peer("dana"), let f = s.peer("finn") else { return false }
            return [p.e2ee, d.e2ee, f.e2ee].allSatisfy { $0 == "encrypted" } && p.epoch == 2 && d.epoch == 2 && f.epoch == 2
                && p.callCode == d.callCode && d.callCode == f.callCode
        }
        try await expectRosters(["phone", "dana", "finn"])
        try await until("everyone hears everyone after the keys changed, at the phone's speaker too") { s in
            guard let p = s.phone, let d = s.peer("dana"), let f = s.peer("finn") else { return false }
            return p.hears(dana, 440) && p.hears(finn, 880) && p.speaker(440) && p.speaker(880)
                && d.hears(phone, 660) && f.hears(phone, 660)
        }
        // finn leaves the group (and the server takes him out of LiveKit), then comes back into
        // LiveKit's room alone with a fresh token, sending with the last key he had: a former
        // member, who must not be heard from now on.
        try await harness.command("finn", "leaveGroupKeepSending", nil)
        try await until("finn's leave changes the keys again") { s in
            s.phone?.epoch == 3 && s.peer("dana")?.epoch == 3 && s.phone?.callCode == s.peer("dana")?.callCode
        }
        try await until("the phone no longer plays finn, and still hears dana") { s in
            guard let p = s.phone else { return false }
            return !p.speakerHasAny(880) && p.speaker(440) && !p.playing.contains(finn) && s.peer("dana")?.hears(phone, 660) == true
        }
        try await Task.sleep(for: .seconds(2))
        state = try await harness.state()
        XCTAssertFalse(state.phone!.speakerHasAny(880), "finn, still sending, stays unheard: \(state.phone!.output)")
        XCTAssertFalse(state.peer("eve")!.hasTone(phone, 660), "eve still hears nothing")
        try await harness.command("finn", "leave", nil)

        // Mute and unmute from the bar.
        app.buttons["call-mute"].tap()
        try await until("dana hears the phone go quiet, its microphone muted") { s in
            guard let d = s.peer("dana") else { return false }
            return d.others[phone]?["micMuted"] as? Bool == true && !d.hasTone(phone, 660)
        }
        XCTAssertEqual(app.buttons["call-mute"].label, "Unmute")
        app.buttons["call-mute"].tap()
        try await until("unmuted, dana hears it again") { $0.peer("dana")?.hears(phone, 660) == true }

        // Deafen: nothing reaches the phone's speaker, it says so in its metadata, and holds its
        // microphone back.
        app.buttons["call-deafen"].tap()
        try await until("dana sees the phone deafened, and silent; the phone's speaker silent") { s in
            guard let d = s.peer("dana"), let p = s.phone else { return false }
            return (d.others[phone]?["metadata"] as? String)?.contains(#""deafened":true"#) == true && !d.hasTone(phone, 660)
                && !p.speakerHasAny(440)
        }
        keep(app, "4 deafened")
        app.buttons["call-deafen"].tap()
        try await until("undeafened, heard again") { s in
            guard let d = s.peer("dana") else { return false }
            return (d.others[phone]?["metadata"] as? String)?.contains(#""deafened":false"#) == true && d.hears(phone, 660)
                && s.phone?.speaker(440) == true
        }

        // Leave: out of the gateway's call and LiveKit's room.
        app.buttons["call-leave"].tap()
        try await until("dana sees the phone leave") { s in
            guard let d = s.peer("dana") else { return false }
            return !d.occupants.contains(phone) && d.others[phone] == nil && s.phone?.phase == "idle"
        }
        XCTAssertFalse(app.buttons["call-leave"].exists, "the bar goes with the call")

        // Back in from Home's live row: this time dana's group welcomes the phone.
        let again = app.buttons["join-\(room)"]
        try require(again, "Home shows the room live, with Join", timeout: 10)
        again.tap()
        try await until("rejoined: one epoch and code with dana") { s in
            guard let p = s.phone, let d = s.peer("dana") else { return false }
            return p.e2ee == "encrypted" && d.e2ee == "encrypted" && p.epoch == d.epoch && p.callCode == d.callCode && (p.epoch ?? 0) > 3
        }
        try await until("and each hears the other") { s in
            s.phone?.hears(dana, 440) == true && s.phone?.speaker(440) == true && s.peer("dana")?.hears(phone, 660) == true
        }
        keep(app, "5 back in")
        app.buttons["call-leave"].tap()
        try await until("out again") { $0.phone?.phase == "idle" }

        // Locked: Join knocks, and dana's yes brings the phone in.
        try await harness.command("dana", "lock", room)
        try await Task.sleep(for: .seconds(1))
        try require(again, "Join still shows on the locked room", timeout: 10)
        again.tap()
        try require(app.descendants(matching: .any)["call-knocking"], "the bar says the phone knocked", timeout: 10)
        try await until("dana hears the knock") { ($0.peer("dana")?.knocks ?? []).contains(phone) }
        keep(app, "6 knocking")
        try await harness.command("dana", "accept", room, userId: phone)
        try await until("let in, the phone joins dana's call") { s in
            guard let p = s.phone, let d = s.peer("dana") else { return false }
            return p.e2ee == "encrypted" && p.epoch == d.epoch && p.callCode == d.callCode
                && p.speaker(440) && d.hears(phone, 660)
        }
        app.buttons["call-leave"].tap()
        for peer in ["dana", "eve", "mallory"] { try await harness.command(peer, "leave", nil) }
    }

    /// Against a server whose tokens last 20 s and whose sweep runs every 3 s from the start
    /// (voicetest.sh's second phase): the call outlives the token it was joined with, the app
    /// going to the background, and LiveKit restarting (everyone reconnects in full with the token
    /// LiveKit refreshed during the call); the sweep takes out whoever only holds an expired token
    /// (eve) and leaves the phone alone; and the server taking the phone out of LiveKit ends its
    /// call, for good.
    func testALongCallOutlivesItsTokenAndTheSweep() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let address = environment["FLUX_VOICE_HARNESS"], let url = URL(string: address) else {
            throw XCTSkip("needs the voice harness: ios/scripts/voicetest.sh")
        }
        let server = environment["FLUX_TEST_SERVER"] ?? "http://127.0.0.1:5270"
        harness = Harness(url: url)
        let setup = try await harness.setup()
        guard setup.phase == "fast" else { throw XCTSkip("for the server with 20 s tokens (voicetest.sh's second phase)") }
        let room = setup.roomId
        let phone = setup.ids["phone"]!
        let tokenLife: TimeInterval = 20

        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxServerURL", server,
                                "-FluxDevToken", setup.phoneToken, "-FluxCallProbe", url.appending(path: "phone").absoluteString,
                                "-FluxCallTone", "660", "-FluxRoom", setup.roomName]
        app.launch()
        let join = app.buttons["join-\(room)"]
        try require(join, "the room's sheet offers Join", timeout: 20)
        join.tap()
        let joinedAt = Date()
        try await harness.command("dana", "join", room)
        try await until("the phone and dana in one call, heard both ways") { s in
            guard let p = s.phone, let d = s.peer("dana") else { return false }
            return p.e2ee == "encrypted" && p.callCode == d.callCode && p.speaker(440) && d.hears(phone, 660)
        }
        // eve: in LiveKit's room on a token only, never in the call.
        try await harness.command("eve", "join", room)
        try await until("eve is in LiveKit's room") { $0.peer("eve")?.connected == true }

        // Off screen for 8 s (less than the 15 s a dropped seat is held), while the sweep runs.
        XCUIDevice.shared.press(.home)
        try await Task.sleep(for: .seconds(8))
        app.activate()
        try await until("back on screen, still in the call and heard both ways", timeout: 40) { s in
            guard let p = s.phone, let d = s.peer("dana") else { return false }
            return p.phase == "connected" && p.speaker(440) && d.hears(phone, 660)
        }

        // Past the token's life: the sweep takes eve out (her token expired, she never joined the
        // call), which shows it runs; the phone, in the call, stays.
        try await until("the sweep takes out eve, whose only claim was an expired token", timeout: 60) { s in
            s.peer("eve")?.connected == false
        }
        var state = try await harness.state()
        XCTAssertEqual(state.phone?.phase, "connected", "the sweep leaves the phone in its call")
        XCTAssertTrue(state.peer("dana")?.hears(phone, 660) == true)

        // LiveKit restarts, past the life of the token the phone joined with: it reconnects in full
        // with the one LiveKit refreshed during the call, and the call goes on, encrypted.
        let waited = Date().timeIntervalSince(joinedAt)
        if waited < tokenLife + 5 { try await Task.sleep(for: .seconds(tokenLife + 5 - waited)) }
        try await harness.command("dana", "restart-livekit", nil)
        try await until("after LiveKit's restart, the call goes on both ways", timeout: 90) { s in
            guard let p = s.phone, let d = s.peer("dana") else { return false }
            return p.phase == "connected" && p.micSourceOpen && p.speaker(440) && d.hears(phone, 660)
        }
        keep(app, "7 after LiveKit restarted")

        // The server takes the phone out of LiveKit (as it does when someone leaves, is moved or
        // removed): the call ends, the gateway hears the phone leave, and it doesn't come back.
        try await harness.command("dana", "remove", nil, userId: phone)
        try await until("the phone's call ends, and the gateway hears it leave") { s in
            guard let p = s.phone, let d = s.peer("dana") else { return false }
            return p.phase == "idle" && p.problem == "You're no longer in the call." && !d.occupants.contains(phone)
        }
        try await Task.sleep(for: .seconds(5))
        state = try await harness.state()
        XCTAssertNil(state.peer("dana")?.others[phone], "the phone doesn't reconnect to LiveKit by itself")
        XCTAssertEqual(state.phone?.phase, "idle")
        XCTAssertTrue(app.descendants(matching: .any)["call-problem"].waitForExistence(timeout: 5), "the bar says why")
        keep(app, "8 taken out")
        try await harness.command("dana", "leave", nil)
    }

    // MARK: Helpers

    /// Everyone named agrees on who holds the call's keys, each with the device key they report.
    private func expectRosters(_ names: [String]) async throws {
        let state = try await harness.state()
        var expected: [String: String] = [:]
        for name in names where name != "phone" {
            let peer = try XCTUnwrap(state.peer(name))
            expected[peer.userId] = peer.fingerprint
        }
        let phone = try XCTUnwrap(state.phone)
        let phoneId = try XCTUnwrap(state.setup.ids["phone"])
        let phoneFingerprint = try XCTUnwrap(phone.roster[phoneId], "the phone is in its own roster")
        expected[phoneId] = phoneFingerprint
        XCTAssertEqual(phone.roster, expected, "the phone's roster")
        for name in names where name != "phone" {
            XCTAssertEqual(state.peer(name)!.roster, expected, "\(name)'s roster")
        }
    }

    private func until(_ what: String, timeout: TimeInterval = 20, _ condition: (Harness.State) -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        var last: Harness.State?
        while Date() < deadline {
            let state = try await harness.state()
            last = state
            if condition(state) { return }
            try await Task.sleep(for: .milliseconds(250))
        }
        XCTFail("timed out: \(what)\n\(last?.summary ?? "no state")")
        throw Missing()
    }

    private func require(_ element: XCUIElement, _ what: String, timeout: TimeInterval) throws {
        guard element.waitForExistence(timeout: timeout) else {
            XCTFail(what)
            throw Missing()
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

/// The harness's side of the test (ios/scripts/voice-interop/harness.mjs).
struct Harness {
    let url: URL

    struct Setup {
        /// Which server voicetest.sh started: "default", or "fast" (20 s tokens, sweeps every 3 s).
        let phase: String
        let roomId: String
        let roomName: String
        let phoneToken: String
        let ids: [String: String]
    }

    /// What one side last said it decodes, from whom.
    struct Side {
        let userId: String
        let fingerprint: String
        let phase: String?
        /// The phone's last problem line, a page peer's connection to LiveKit.
        let problem: String?
        let connected: Bool
        let e2ee: String?
        let epoch: Int?
        let callCode: String?
        /// user id to fingerprint.
        let roster: [String: String]
        let heard: [String: [String: Any]]
        let others: [String: [String: Any]]
        let occupants: [String]
        let knocks: [String]
        let unheard: [String]
        /// The phone's: the mix to the speaker, the encoder's input, the source gate, sending,
        /// whose microphones play.
        let output: [String: Any]
        let capture: [String: Any]
        let micSourceOpen: Bool
        let canSend: Bool
        let playing: [String]

        init(_ json: [String: Any]) {
            userId = json["userId"] as? String ?? ""
            fingerprint = json["fingerprint"] as? String ?? ""
            phase = json["phase"] as? String
            problem = json["problem"] as? String
            connected = json["connected"] as? Bool ?? false
            e2ee = json["e2ee"] as? String
            epoch = json["epoch"] as? Int
            callCode = json["callCode"] as? String
            var roster: [String: String] = [:]
            for entry in json["roster"] as? [[String: Any]] ?? [] {
                if let user = entry["userId"] as? String, let fingerprint = entry["fingerprint"] as? String { roster[user] = fingerprint }
            }
            self.roster = roster
            heard = json["heard"] as? [String: [String: Any]] ?? [:]
            others = json["others"] as? [String: [String: Any]] ?? [:]
            occupants = json["occupants"] as? [String] ?? []
            knocks = json["knocks"] as? [String] ?? []
            output = json["output"] as? [String: Any] ?? [:]
            capture = json["capture"] as? [String: Any] ?? [:]
            micSourceOpen = json["micSourceOpen"] as? Bool ?? false
            canSend = json["canSend"] as? Bool ?? false
            playing = json["playing"] as? [String] ?? []
            unheard = json["unheard"] as? [String] ?? []
        }

        private func reading(_ identity: String, _ hertz: Int) -> (rms: Double, share: Double) {
            let entry = heard[identity] ?? [:]
            let tones = entry["tones"] as? [String: Double] ?? [:]
            return (entry["rms"] as? Double ?? 0, tones[String(hertz)] ?? 0)
        }

        /// Decodes `identity`'s tone clearly: loud enough, and mostly that tone.
        func hears(_ identity: String, _ hertz: Int) -> Bool {
            let (rms, share) = reading(identity, hertz)
            return rms > 0.05 && share > 0.6
        }

        /// Anything of the tone at all (a side that can't decode hears silence or noise).
        func hasTone(_ identity: String, _ hertz: Int) -> Bool {
            let (rms, share) = reading(identity, hertz)
            return rms > 0.01 && share > 0.4
        }

        /// A measurement holds `hertz` clearly. In a mix of two or three tones each one's share is
        /// about 0.7 or 0.58, so the bar is lower than for one track.
        static func has(_ reading: [String: Any], _ hertz: Int) -> Bool {
            let tones = reading["tones"] as? [String: Double] ?? [:]
            return (reading["rms"] as? Double ?? 0) > 0.05 && (tones[String(hertz)] ?? 0) > 0.4
        }

        /// The phone's speaker plays `hertz` clearly.
        func speaker(_ hertz: Int) -> Bool { Self.has(output, hertz) }

        /// Any of `hertz` at the phone's speaker at all.
        func speakerHasAny(_ hertz: Int) -> Bool {
            let tones = output["tones"] as? [String: Double] ?? [:]
            return (output["rms"] as? Double ?? 0) > 0.005 && (tones[String(hertz)] ?? 0) > 0.2
        }

        var summary: String {
            let sounds = heard.map { identity, entry in "\(identity.prefix(8)): \(entry["rms"] ?? 0) \(entry["tones"] ?? [:])" }
            return "e2ee \(e2ee ?? "-") epoch \(epoch.map(String.init) ?? "-") code \(callCode ?? "-") heard [\(sounds.joined(separator: "; "))]"
                + (output.isEmpty ? "" : " speaker \(output["rms"] ?? 0) \(output["tones"] ?? [:]) source \(micSourceOpen) send \(canSend)")
        }
    }

    struct State {
        let setup: Setup
        let phone: Side?
        let peers: [String: Side]

        func peer(_ name: String) -> Side? { peers[name] }

        var summary: String {
            (["phone: \(phone?.summary ?? "nothing yet")"] + peers.sorted { $0.key < $1.key }.map { "\($0.key): \($0.value.summary)" })
                .joined(separator: "\n")
        }
    }

    func setup() async throws -> Setup {
        let json = try await get("setup")
        let room = json["room"] as? [String: Any] ?? [:]
        let people = json["people"] as? [String: [String: Any]] ?? [:]
        return Setup(phase: json["phase"] as? String ?? "default", roomId: room["id"] as? String ?? "", roomName: room["name"] as? String ?? "",
                     phoneToken: json["phoneToken"] as? String ?? "", ids: people.compactMapValues { $0["userId"] as? String })
    }

    func state() async throws -> State {
        let json = try await get("state")
        let setupJSON = json["setup"] as? [String: Any] ?? [:]
        let room = setupJSON["room"] as? [String: Any] ?? [:]
        let people = setupJSON["people"] as? [String: [String: Any]] ?? [:]
        let setup = Setup(phase: setupJSON["phase"] as? String ?? "default", roomId: room["id"] as? String ?? "", roomName: room["name"] as? String ?? "",
                          phoneToken: setupJSON["phoneToken"] as? String ?? "", ids: people.compactMapValues { $0["userId"] as? String })
        // The phone's report says nothing of who it is; the setup does.
        var phone = (json["phone"] as? [String: Any]).map { report -> Side in
            var report = report
            report["userId"] = setup.ids["phone"]
            return Side(report)
        }
        if let at = json["phoneAt"] as? Double, let now = json["now"] as? Double, now - at > 3000 { phone = nil }
        let peers = (json["peers"] as? [String: [String: Any]] ?? [:]).mapValues(Side.init)
        return State(setup: setup, phone: phone, peers: peers)
    }

    /// Has the page's peer do something, and returns once it's done.
    func command(_ peer: String, _ action: String, _ channelId: String?, userId: String? = nil) async throws {
        var request = URLRequest(url: url.appending(path: "command"), timeoutInterval: 40)
        request.httpMethod = "POST"
        var body: [String: Any] = ["peer": peer, "action": action]
        if let channelId { body["channelId"] = channelId }
        if let userId { body["userId"] = userId }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await URLSession.shared.data(for: request)
        if (response as? HTTPURLResponse)?.statusCode != 200 {
            XCTFail("\(peer) \(action): \(String(decoding: data, as: UTF8.self))")
        }
    }

    private func get(_ path: String) async throws -> [String: Any] {
        let (data, _) = try await URLSession.shared.data(from: url.appending(path: path))
        return try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
    }
}
