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
        harness = Harness(url: url)
        let setup = try await harness.setup()
        guard setup.phase == "default" else { throw XCTSkip("for the server with its own settings (voicetest.sh's first phase)") }
        let room = setup.roomId
        let (phone, dana, finn, mallory) = (setup.ids["phone"]!, setup.ids["dana"]!, setup.ids["finn"]!, setup.ids["mallory"]!)

        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxServerURL", setup.phoneServer,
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
        // The tone went in where a microphone does from the call's start; none of it reached the
        // encoder before the gate opened.
        let opened = try await harness.state()
        XCTAssertEqual(opened.phone?.leaks, 0, "the microphone reached the encoder before its gate opened")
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
        XCTAssertTrue(app.buttons["live-\(setup.roomName)"].exists, "Home's channel bar shows the room live")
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

        // On Home the bar hangs between the channel bar and the conversation.
        XCTAssertTrue(app.buttons["call-leave"].waitForExistence(timeout: 5), "the call bar shows on Home")
        XCTAssertGreaterThan(app.buttons["call-mute"].frame.minY, app.buttons["channel-menu"].frame.maxY, "under the channel bar")
        XCTAssertLessThan(app.buttons["call-mute"].frame.minY, app.frame.midY, "at the top, over the conversation")
        keep(app, "2b on Home")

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
            XCTAssertGreaterThan(peer.packets(phone), 0, "the phone's frames reach \(name): \(peer.heard[phone] ?? [:])")
            XCTAssertFalse(peer.hasTone(phone, 660), "\(name) can't hear the phone: \(peer.heard[phone] ?? [:])")
            XCTAssertFalse(peer.hasTone(dana, 440), "\(name) can't hear dana: \(peer.heard[dana] ?? [:])")
            XCTAssertEqual(peer.toneBlocks(phone, 660), 0, "\(name) never heard the phone: \(peer.heard[phone] ?? [:])")
            XCTAssertEqual(peer.toneBlocks(dana, 440), 0, "\(name) never heard dana: \(peer.heard[dana] ?? [:])")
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
        XCTAssertTrue(p.subscriptions.contains { $0["identity"] == mallory }, "mallory's microphone did reach the phone: \(p.subscriptions)")
        XCTAssertEqual(p.trackBlocks(mallory, 550), 0, "her track, as the phone decoded it, never held her tone")
        XCTAssertEqual(p.speakerBlocks(550), 0, "nor did the speaker, at any moment of the call")
        XCTAssertEqual(p.speakerBlocks(770), 0, "nor the ghost's, ever")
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
        // finn keeps dana's frame key of this epoch, as any member can.
        try await harness.command("finn", "steal", nil, userId: dana)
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
        // The server puts finn in LiveKit's room under dana's identity, sending under the key he
        // kept of epoch 2: the phone holds no key at that index for her any more, so nothing of
        // it decrypts or plays.
        let danaTracks = try await harness.state().phone?.subscriptions.filter { $0["identity"] == dana }.count ?? 0
        try await harness.command("forger", "forge", room)
        try await until("the forged track reaches the phone's decryptor") { s in
            guard let p = s.phone, p.subscriptions.filter({ $0["identity"] == dana }).count > danaTracks,
                  let sid = p.subscriptions.last(where: { $0["identity"] == dana })?["sid"] else { return false }
            return p.tracks.contains { $0["sid"] as? String == sid && !($0["decryptor"] as? String ?? "").isEmpty }
        }
        state = try await harness.state()
        XCTAssertTrue(state.phone?.tracks.contains { $0["identity"] as? String == dana && Harness.Side.failed($0) } == true,
                      "the forged frames failed to decrypt: \(state.phone?.tracks ?? [])")
        try await Task.sleep(for: .seconds(3))
        state = try await harness.state()
        XCTAssertEqual(state.phone?.trackBlocks(dana, 990), 0, "the forged frames never decoded")
        XCTAssertEqual(state.phone?.speakerBlocks(990), 0, "nor played")
        keep(app, "3a forgery under an old key")
        try await harness.command("forger", "leave", nil)
        try await harness.command("dana", "relink", nil)
        try await until("dana back in LiveKit's room, heard both ways") { s in
            s.phone?.speaker(440) == true && s.peer("dana")?.hears(phone, 660) == true
        }

        // His keys are gone from the phone, not only unused: none of his slots holds a key, and of
        // dana's only this epoch's once the 1.5 s after his leave are over.
        try await until("no key of finn's left on the phone, one of dana's") { s in
            guard let p = s.phone, let epoch = p.epoch else { return false }
            return p.liveKeys[finn] == nil && p.liveKeys[dana] == [epoch % 16]
        }
        try await harness.command("finn", "leave", nil)
        let afterFinn = try await harness.state().phone?.speakerBlocks(880) ?? 0

        // dana's track goes on marked encrypted, its frames in clear at 990 Hz: bare, with
        // LiveKit's default "magic bytes", with the trailer LiveKit named for server-injected
        // frames, and as LiveKit's own Opus silence frame with that trailer (which libwebrtc lets
        // skip decryption if it has the trailer). Every one must reach the decryptor and fail
        // there, on a track that has decrypted before; none of it may decode or play.
        // The last only if this LiveKit names a trailer at all.
        let sif = (try await harness.state().peer("dana")?.sifTrailer ?? 0) > 0
        if !sif { print("LiveKit named no trailer for server-injected frames: that case is skipped") }
        for mode in ["clear", "magic"] + (sif ? ["sif", "silence"] : []) {
            try await harness.command("dana", "sendClear", nil, extra: ["mode": mode])
            try await until("dana's frames in clear (\(mode)) reach the phone's decryptor") { s in
                guard let p = s.phone else { return false }
                return p.tracks.contains { $0["identity"] as? String == dana && Harness.Side.failed($0) } || p.trackBlocks(dana, 990) > 0
            }
            try await Task.sleep(for: .seconds(3))
            let seen = try await harness.state()
            XCTAssertEqual(seen.phone?.trackBlocks(dana, 990), 0, "nothing of dana's clear frames decoded (\(mode))")
            XCTAssertEqual(seen.phone?.speakerBlocks(990), 0, "nor reached the speaker (\(mode))")
            // dana sends all along and none of it decrypts: the phone says so.
            try await until("the phone says dana's audio can't be decrypted (\(mode))") { $0.phone?.unreadable.contains(dana) == true }
            try await harness.command("dana", "sendClear", nil, extra: ["mode": "off"])
            try await until("dana encrypting again, heard again") { $0.phone?.speaker(440) == true }
            try await until("and no longer said not to decrypt (\(mode))") { $0.phone?.unreadable.contains(dana) == false }
        }

        // dana mutes: LiveKit's SFU sends a second of Opus silence of its own on her track, which
        // never decrypts here (no frame skips decryption), and nothing of hers after it. Her mute
        // is not her audio failing to decrypt, however long it lasts.
        try await harness.command("dana", "mute", nil)
        try await until("dana's mute: the server's silence fails at the phone's decryptor") { s in
            s.phone?.tracks.contains { $0["identity"] as? String == dana && Harness.Side.failed($0) } == true
        }
        try await Task.sleep(for: .seconds(4))
        let muted = try await harness.state().phone?.unreadable ?? []
        XCTAssertFalse(muted.contains(dana), "dana muted is not dana's audio failing to decrypt: \(muted)")
        try await harness.command("dana", "unmute", nil)
        try await until("dana unmuted, heard again") { $0.phone?.speaker(440) == true }
        let back = try await harness.state().phone?.unreadable ?? []
        XCTAssertFalse(back.contains(dana), "nor once she's back: \(back)")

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

        // Back in from the live room's chip, its sheet's Join: this time dana's group welcomes the phone.
        let chip = app.buttons["live-\(setup.roomName)"]
        try require(chip, "the channel bar shows the room live", timeout: 10)
        chip.tap()
        let again = app.buttons["join-\(room)"]
        try require(again, "its sheet has Join", timeout: 10)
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
        chip.tap()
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
        // All call long, at every moment: no tone of mallory's, the ghost's or a forgery at the
        // speaker, nothing of finn's after he left, and nothing at the encoder with its gate shut.
        state = try await harness.state()
        let end = try XCTUnwrap(state.phone)
        XCTAssertEqual(end.speakerBlocks(550), 0)
        XCTAssertEqual(end.speakerBlocks(770), 0)
        XCTAssertEqual(end.speakerBlocks(990), 0)
        XCTAssertEqual(end.speakerBlocks(880), afterFinn, "finn was never heard again")
        XCTAssertEqual(end.leaks, 0, "the encoder never had the microphone while its gate was shut: \(end.capture["leakTimes"] ?? [])")
        // And the two in LiveKit's room without the call's keys never heard the phone or dana, at
        // any moment of the call.
        for name in ["eve", "mallory"] {
            let peer = try XCTUnwrap(state.peer(name))
            XCTAssertEqual(peer.toneBlocks(phone, 660), 0, "\(name) never heard the phone: \(peer.heard[phone] ?? [:])")
            XCTAssertEqual(peer.toneBlocks(dana, 440), 0, "\(name) never heard dana: \(peer.heard[dana] ?? [:])")
        }
        app.buttons["call-leave"].tap()
        for peer in ["dana", "eve", "mallory"] { try await harness.command(peer, "leave", nil) }
    }

    /// Against a server whose tokens last 20 s and whose sweep runs every 3 s from the start
    /// (voicetest.sh's second phase), with the phone's gateway behind a server that lies on
    /// command (liar.mjs):
    /// - the gateway drops while finn leaves: back, the phone joins again and keeps no key of his;
    /// - the call outlives the app going to the background, and the sweep takes out eve (only an
    ///   expired token) but not the phone;
    /// - the server adds a listener it hides from the phone's occupant list and takes it away
    ///   within moments, twice: the phone flags it at once and keeps the warning until seen;
    /// - the server withholds e2ee_execute and keeps the phone's epoch moving: the phone still
    ///   leaves X's key within the deadline;
    /// - LiveKit restarts past the token's life: a full reconnect, and the microphone's gate opens
    ///   again;
    /// - the server takes the phone out of LiveKit: the call ends for good;
    /// - the server hands the phone a token under dana's identity: it leaves instead of sending.
    func testALongCallOutlivesItsTokenAndTheSweep() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let address = environment["FLUX_VOICE_HARNESS"], let url = URL(string: address) else {
            throw XCTSkip("needs the voice harness: ios/scripts/voicetest.sh")
        }
        harness = Harness(url: url)
        let setup = try await harness.setup()
        guard setup.phase == "fast" else { throw XCTSkip("for the server with 20 s tokens (voicetest.sh's second phase)") }
        let room = setup.roomId
        let (phone, dana, finn, spy) = (setup.ids["phone"]!, setup.ids["dana"]!, setup.ids["finn"]!, setup.ids["spy"]!)
        let tokenLife: TimeInterval = 20

        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxServerURL", setup.phoneServer,
                                "-FluxDevToken", setup.phoneToken, "-FluxCallProbe", url.appending(path: "phone").absoluteString,
                                "-FluxCallTone", "660", "-FluxRoom", setup.roomName]
        app.launch()
        // The room's sheet offers it (the channel menu's row of the room does too).
        let join = app.buttons.matching(identifier: "join-\(room)").firstMatch
        try require(join, "the room's sheet offers Join", timeout: 20)
        // dana first: the phone's first call publishes its microphone, then waits for the welcome
        // and its execute, all with the tone going in, before its gate may open.
        try await harness.command("dana", "join", room)
        join.tap()
        var joinedAt = Date()
        try await until("the phone and dana in one call, heard both ways") { s in
            guard let p = s.phone, let d = s.peer("dana") else { return false }
            return p.e2ee == "encrypted" && p.callCode == d.callCode && p.speaker(440) && d.hears(phone, 660)
        }
        var state = try await harness.state()
        XCTAssertEqual(state.phone?.leaks, 0, "the microphone reached the encoder before its gate opened")
        // eve: in LiveKit's room on a token only, never in the call.
        try await harness.command("eve", "join", room)

        // The gateway drops and stays down while finn leaves; back, the phone joins the group again
        // as a newcomer, and the keys it held of finn are gone.
        try await harness.command("finn", "join", room)
        try await until("finn in the call too") { s in
            guard let p = s.phone, let f = s.peer("finn") else { return false }
            return p.roster[finn] != nil && p.callCode == f.callCode && p.speaker(880) && (p.liveKeys[finn] ?? []).count > 0
        }
        try await harness.lie(["down": true, "drop": true])
        try await Task.sleep(for: .seconds(1))
        try await harness.command("finn", "leave", nil)
        try await Task.sleep(for: .seconds(3))
        try await harness.lie(["down": false])
        try await until("back on the gateway: in the group with dana, finn's keys gone", timeout: 40) { s in
            guard let p = s.phone, let d = s.peer("dana") else { return false }
            return p.e2ee == "encrypted" && p.epoch == d.epoch && p.callCode == d.callCode && p.roster[finn] == nil
                && p.liveKeys[finn] == nil && p.speaker(440) && d.hears(phone, 660)
        }
        state = try await harness.state()
        XCTAssertGreaterThan(state.liar["drops"] ?? 0, 0, "the gateway did drop")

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
        state = try await harness.state()
        XCTAssertEqual(state.phone?.phase, "connected", "the sweep leaves the phone in its call")
        XCTAssertTrue(state.peer("dana")?.hears(phone, 660) == true)

        // A listener the server adds and hides from the phone's occupant list, and takes out
        // again within moments, twice: flagged at once, and the warning stays until it is seen.
        try await harness.lie(["hide": [spy]])
        try await harness.command("spy", "join", room)
        try await until("the spy holds the call's keys (dana's roster)") { $0.peer("dana")?.roster[spy] != nil }
        try await until("the phone flags the spy at once", timeout: 3) { $0.phone?.hidden.contains(spy) == true }
        try await harness.command("spy", "leave", nil)
        try await until("the spy is out of the group") { $0.peer("dana")?.roster[spy] == nil && $0.phone?.roster[spy] == nil }
        try await Task.sleep(for: .seconds(2))
        state = try await harness.state()
        XCTAssertTrue(state.phone?.hidden.contains(spy) == true, "still flagged once the server took it away")
        XCTAssertTrue(state.phone?.formerlyHidden.contains(spy) == true)
        try await harness.command("spy", "join", room)
        try await until("the spy back in the group") { $0.peer("dana")?.roster[spy] != nil }
        try await harness.command("spy", "leave", nil)
        try await until("and out again") { $0.phone?.roster[spy] == nil }
        app.buttons["call-room"].tap()
        try require(app.descendants(matching: .any)["call-alert"], "the call's details warn of the spy", timeout: 5)
        keep(app, "7 a hidden listener came and went")
        app.buttons["call-security-seen"].tap()
        try await until("seen, and gone: the warning goes") { $0.phone?.hidden.isEmpty == true }
        app.buttons["call-details-done"].tap()
        try await harness.lie(["hide": []])

        // The server withholds e2ee_execute and keeps the phone's epoch moving every 2 s (it answers
        // the phone's self-updates itself): the phone leaves X's key within the deadline anyway,
        // and dana, still at X, no longer decrypts it.
        let churnStart = Date()
        try await harness.lie(["withholdExecute": true, "churnMs": 2000])
        try await until("the phone moves off X's key though no execute comes", timeout: 12) { s in
            guard let d = s.peer("dana") else { return false }
            return !d.hasTone(phone, 660) && (s.liar["churned"] ?? 0) >= 1
        }
        XCTAssertLessThan(Date().timeIntervalSince(churnStart), 10, "within the 5 s deadline of the first epoch after X")
        state = try await harness.state()
        XCTAssertGreaterThanOrEqual(state.liar["churned"] ?? 0, 3, "the epoch moved more often than the deadline")
        try await harness.lie(["withholdExecute": false, "churnMs": 0])
        app.buttons["call-leave"].tap()
        try await until("out of that call") { $0.phone?.phase == "idle" }
        try openRoomSheet(app, setup.roomName, join)
        join.tap()
        joinedAt = Date()
        try await until("in again with dana, heard both ways") { s in
            guard let p = s.phone, let d = s.peer("dana") else { return false }
            return p.e2ee == "encrypted" && p.callCode == d.callCode && p.speaker(440) && d.hears(phone, 660)
        }

        // LiveKit restarts, past the life of the token the phone joined with: it reconnects in full
        // with the one LiveKit refreshed during the call, the microphone's gate opens again once
        // the new publication's encryptor reports in, and the call goes on, encrypted.
        let waited = Date().timeIntervalSince(joinedAt)
        if waited < tokenLife + 5 { try await Task.sleep(for: .seconds(tokenLife + 5 - waited)) }
        let before = try await harness.state().phone?.published?["sid"] as? String
        try await harness.command("dana", "restart-livekit", nil)
        try await until("after LiveKit's restart, the microphone published again and the call goes on both ways", timeout: 90) { s in
            guard let p = s.phone, let d = s.peer("dana"), let sid = p.published?["sid"] as? String else { return false }
            return sid != before && p.phase == "connected" && p.micSourceOpen && p.speaker(440) && d.hears(phone, 660)
        }
        keep(app, "8 after LiveKit restarted")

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
        keep(app, "9 taken out")

        // The server hands the phone a LiveKit token under dana's identity: under it the phone
        // would encrypt with dana's key. It leaves without publishing.
        try await harness.lie(["tokenAs": dana])
        try openRoomSheet(app, setup.roomName, join)
        join.tap()
        try await until("the phone leaves a call that has it as someone else") { s in
            s.phone?.phase == "idle" && s.phone?.problem == "The server put you in the call as someone else, so you left it."
        }
        state = try await harness.state()
        XCTAssertGreaterThan(state.liar["tokens"] ?? 0, 0, "the token was dana's")
        XCTAssertNil(state.phone?.published, "nothing was published")
        XCTAssertEqual(state.phone?.leaks, 0, "nothing of the microphone reached the encoder while its gate was shut, all session")
        keep(app, "10 not as dana")
        try await harness.lie(["tokenAs": NSNull()])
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

    /// Join again, from the live room's chip on Home's channel bar: its sheet has Join.
    private func openRoomSheet(_ app: XCUIApplication, _ roomName: String, _ join: XCUIElement) throws {
        if !join.exists {
            let chip = app.buttons["live-\(roomName)"]
            try require(chip, "the channel bar shows the room live", timeout: 10)
            chip.tap()
        }
        try require(join, "Join again", timeout: 10)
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
        /// Where the phone reaches flux-server: the server that lies on command (liar.mjs).
        let phoneServer: String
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
        /// The phone's remote microphones (sid, identity, decryptor, reading), every one it was
        /// sent, the key slots its room holds per person, its own publication.
        let tracks: [[String: Any]]
        let subscriptions: [[String: String]]
        let liveKeys: [String: [Int]]
        let published: [String: Any]?
        /// The phone's security warnings, and blocks of its tone at the encoder with the gate shut.
        let hidden: [String]
        let formerlyHidden: [String]
        /// Key holders whose audio the phone says it can't decrypt.
        let unreadable: [String]
        let leaks: Int?
        /// A page peer's: the length of the trailer LiveKit named for server-injected frames.
        let sifTrailer: Int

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
            tracks = json["tracks"] as? [[String: Any]] ?? []
            subscriptions = json["subscriptions"] as? [[String: String]] ?? []
            liveKeys = json["liveKeys"] as? [String: [Int]] ?? [:]
            published = json["published"] as? [String: Any]
            let security = json["security"] as? [String: Any] ?? [:]
            hidden = security["hidden"] as? [String] ?? []
            formerlyHidden = security["formerlyHidden"] as? [String] ?? []
            unreadable = json["unreadable"] as? [String] ?? []
            leaks = capture["leaks"] as? Int
            sifTrailer = json["sifTrailer"] as? Int ?? 0
        }

        /// 100 ms blocks that held `hertz` since the session began: at the speaker, or in
        /// `identity`'s tracks as the phone decoded them.
        func speakerBlocks(_ hertz: Int) -> Int { Self.blocks(output, hertz) }

        func trackBlocks(_ identity: String, _ hertz: Int) -> Int {
            tracks.filter { $0["identity"] as? String == identity }
                .reduce(0) { $0 + Self.blocks($1["reading"] as? [String: Any] ?? [:], hertz) }
        }

        static func blocks(_ reading: [String: Any], _ hertz: Int) -> Int {
            (reading["blocks"] as? [String: Int] ?? [:])[String(hertz)] ?? 0
        }

        /// A track whose frames reached the decryptor and didn't decrypt.
        static func failed(_ track: [String: Any]) -> Bool {
            ["decryption_failed", "missing_key", "decryptionFailed", "missingKey"].contains(track["decryptor"] as? String ?? "")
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

        /// The tone, now: loud enough and mostly that tone, the bar the page counts blocks by
        /// (peer.ts, HEARD_RMS and HEARD_SHARE). A side that can't decode hears silence, or noise
        /// that scores high shares only at tiny levels.
        func hasTone(_ identity: String, _ hertz: Int) -> Bool {
            let (rms, share) = reading(identity, hertz)
            return rms >= 0.02 && share >= 0.6
        }

        /// 100 ms blocks a page peer heard `identity`'s tone in, since it was subscribed.
        func toneBlocks(_ identity: String, _ hertz: Int) -> Int {
            ((heard[identity] ?? [:])["blocks"] as? [String: Int] ?? [:])[String(hertz)] ?? 0
        }

        /// RTP packets a page peer received from `identity`.
        func packets(_ identity: String) -> Int {
            ((heard[identity] ?? [:])["rtp"] as? [String: Any])?["packets"] as? Int ?? 0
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
        /// What the lying server has done: drops, withheld executes, churned epochs, swapped tokens.
        let liar: [String: Int]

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
        return Setup(phase: json["phase"] as? String ?? "default", phoneServer: json["phoneServer"] as? String ?? "",
                     roomId: room["id"] as? String ?? "", roomName: room["name"] as? String ?? "",
                     phoneToken: json["phoneToken"] as? String ?? "", ids: people.compactMapValues { $0["userId"] as? String })
    }

    func state() async throws -> State {
        let json = try await get("state")
        let setupJSON = json["setup"] as? [String: Any] ?? [:]
        let room = setupJSON["room"] as? [String: Any] ?? [:]
        let people = setupJSON["people"] as? [String: [String: Any]] ?? [:]
        let setup = Setup(phase: setupJSON["phase"] as? String ?? "default", phoneServer: setupJSON["phoneServer"] as? String ?? "",
                          roomId: room["id"] as? String ?? "", roomName: room["name"] as? String ?? "",
                          phoneToken: setupJSON["phoneToken"] as? String ?? "", ids: people.compactMapValues { $0["userId"] as? String })
        // The phone's report says nothing of who it is; the setup does.
        var phone = (json["phone"] as? [String: Any]).map { report -> Side in
            var report = report
            report["userId"] = setup.ids["phone"]
            return Side(report)
        }
        if let at = json["phoneAt"] as? Double, let now = json["now"] as? Double, now - at > 3000 { phone = nil }
        let peers = (json["peers"] as? [String: [String: Any]] ?? [:]).mapValues(Side.init)
        return State(setup: setup, phone: phone, peers: peers, liar: json["liar"] as? [String: Int] ?? [:])
    }

    /// Has the page's peer do something, and returns once it's done.
    /// What the lying server tells the phone from now on (liar.mjs; NSNull clears a lie).
    func lie(_ lies: [String: Any]) async throws {
        try await command("dana", "lie", nil, extra: ["lies": lies])
    }

    func command(_ peer: String, _ action: String, _ channelId: String?, userId: String? = nil, extra: [String: Any] = [:]) async throws {
        var request = URLRequest(url: url.appending(path: "command"), timeoutInterval: 40)
        request.httpMethod = "POST"
        var body: [String: Any] = extra.merging(["peer": peer, "action": action]) { _, new in new }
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
