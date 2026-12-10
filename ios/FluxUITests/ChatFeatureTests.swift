import FluxProtocol
import XCTest

/// The chat past sending and reading, end to end against the dev stack: the long-press sheet's
/// pin, forward, copy, open link and an admin's delete; pins listed and jumped to; a swipe into a
/// thread and following it; polls created, voted in and ended; search narrowed by a filter,
/// opening its result in place; the viewer going through a channel's pictures, and Open image;
/// stickers and GIFs; drafts kept over a relaunch, and the New divider.
@MainActor
final class ChatFeatureTests: XCTestCase {
    let server = URL(string: ProcessInfo.processInfo.environment["FLUX_TEST_SERVER"] ?? "http://127.0.0.1:5250")!

    override func setUp() {
        continueAfterFailure = false
        addUIInterruptionMonitor(withDescription: "Notifications") { alert in
            guard alert.buttons["Allow"].exists else { return false }
            alert.buttons["Allow"].tap()
            return true
        }
    }

    /// Pin from the sheet (the owner may), the mark under the message and the header's list, a
    /// jump from it; Forward with a note into another channel; Copy text; Open link on a masked
    /// link, which asks first; and the owner deleting someone else's message.
    func testPinForwardCopyAndAdminDelete() async throws {
        let tag = String(UUID().uuidString.prefix(6)).lowercased()
        // Whoever owns the server runs the app (maya, on a fresh one); someone new, who can't be
        // the owner, writes the messages it pins, forwards and deletes.
        let maya = try await Peer.signIn("maya", server: server)
        defer { maya.gateway.stop() }
        let owner = try await Owner.of(maya, server: server)
        let poster = try await Peer.signIn("pin\(tag)", server: server)
        defer { poster.gateway.stop() }
        let general = try await poster.channel(named: "general")
        let side = try await poster.ownerMakesChannel("fwd\(tag)", server: server)
        try await poster.say("pin me \(tag)", in: general)
        try await poster.say("forward me \(tag)", in: general)
        try await poster.say("delete me \(tag)", in: general)
        try await poster.say("plan \(tag) is [here](https://flux.invalid/plan)", in: general)
        let pinned = try await poster.message(containing: "pin me \(tag)", in: general)
        let forwarded = try await poster.message(containing: "forward me \(tag)", in: general)
        let doomed = try await poster.message(containing: "delete me \(tag)", in: general)

        let app = launch(token: owner.token, open: "general")
        let pinMe = app.staticTexts["pin me \(tag)"]
        try require(pinMe, timeout: 15)

        // Pin: the sheet offers it to the owner; the message says who pinned it.
        try openActions(on: pinMe, in: app)
        keep(app, "20 actions sheet")
        app.buttons["action-Pin message"].tap()
        try require(labeled(app, "Pinned by \(owner.name)"), "the pin mark shows", timeout: 10)
        try await waitUntil { try await poster.api.pins(channelId: general.id).contains { $0.id == pinned.id } }

        // A long press on a reaction says who reacted.
        try await poster.react("🔥", to: pinned)
        let chip = app.buttons["reaction-\(pinned.id)-🔥"]
        try require(chip, "the reaction arrives", timeout: 10)
        chip.settle()
        chip.press(forDuration: 0.6)
        // The sheet's tab for the emoji, with who chose it under it.
        let tab = app.buttons["🔥, 1"]
        try require(tab, "who reacted shows", timeout: 5)
        keep(app, "20b reactors")
        let grip = tab.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        grip.press(forDuration: 0.05, thenDragTo: grip.withOffset(CGVector(dx: 0, dy: 600)), withVelocity: .fast, thenHoldForDuration: 0)
        try await hittable(app.buttons["pins"], "the reactors sheet closes")

        // The header's pins list it; a tap jumps to it.
        app.buttons["pins"].tap()
        let pin = app.descendants(matching: .any)["pin-\(pinned.id)"]
        try require(pin, "the pins list it", timeout: 10)
        keep(app, "21 pins")
        app.buttons["Jump to message"].firstMatch.tap()
        try await hittable(pinMe, "the jump shows it")

        // Forward, with a note, into the other channel.
        let forwardMe = app.staticTexts["forward me \(tag)"]
        try openActions(on: forwardMe, in: app)
        app.buttons["action-Forward"].tap()
        let destination = app.buttons["forward-to-fwd\(tag)"]
        try require(destination, "the forward sheet lists channels", timeout: 5)
        destination.tap()
        let note = field(app, "forward-note")
        note.tap()
        note.typeText("look \(tag)")
        keep(app, "22 forward")
        app.buttons["forward-send"].tap()
        try await waitUntil {
            let items = try await poster.api.messages(channelId: side.id).items
            return items.contains { $0.forward?.messageId == forwarded.id } && items.contains { $0.content == "look \(tag)" }
        }

        // Copy text says so.
        try openActions(on: forwardMe, in: app)
        app.buttons["action-Copy text"].tap()
        try require(labeled(app, "Copied"), "copying says so", timeout: 5)

        // Open link on a masked link asks first, with the whole address, as a tap on it does.
        let plan = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "plan \(tag)")).firstMatch
        try openActions(on: plan, in: app)
        app.buttons["action-Open link"].tap()
        let asking = app.alerts["Open link"]
        try require(asking, "a masked link asks before it opens", timeout: 5)
        let address = asking.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "https://flux.invalid/plan")).firstMatch
        try require(address, "it shows where the link goes", timeout: 2)
        let cancel = asking.buttons["Cancel"]
        for _ in 0..<20 where !cancel.isHittable { try await Task.sleep(for: .milliseconds(100)) }
        cancel.tap()

        // The owner deletes someone else's message, asked first by their name.
        let deleteMe = app.staticTexts["delete me \(tag)"]
        try openActions(on: deleteMe, in: app)
        app.buttons["action-Delete message"].tap()
        let confirm = app.alerts["Delete pin\(tag)'s message"].buttons["Delete"]
        try require(confirm, "deleting asks first, naming whose it is", timeout: 5)
        for _ in 0..<20 where !confirm.isHittable { try await Task.sleep(for: .milliseconds(100)) }
        confirm.tap()
        try await waitUntil { try await !poster.api.messages(channelId: general.id).items.contains { $0.id == doomed.id } }
    }

    /// A swipe to the left replies: in a channel that is the message's thread, started by the
    /// reply. Posting follows it; the header's bell unfollows; the channel's threads list it.
    func testSwipeIntoAThreadAndFollowIt() async throws {
        let tag = String(UUID().uuidString.prefix(6)).lowercased()
        let maya = try await Peer.signIn("maya", server: server)
        defer { maya.gateway.stop() }
        let me = try await APIClient(baseURL: server).signInLocally(username: "sam\(tag)")
        let mine = APIClient(baseURL: server).signedIn(as: me.token)
        let general = try await maya.ownerMakesChannel("swipe\(tag)", server: server)
        let question = "swipe me \(tag)"
        try await maya.say(question, in: general)
        let asked = try await maya.message(containing: question, in: general)

        let app = launch(token: me.token, open: "swipe\(tag)")
        let text = app.staticTexts[question]
        try require(text, timeout: 15)
        let start = text.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: -220, dy: 0)), withVelocity: .fast, thenHoldForDuration: 0)
        try require(app.textFields["thread-name"], "the swipe starts a thread from it", timeout: 5)
        let composer = field(app, "composer")
        composer.tap()
        composer.typeText("on it")
        app.buttons["send"].tap()

        var thread: ChatThread?
        try await waitUntil {
            thread = try await maya.api.threads(serverId: general.serverId).first { $0.starterMessageId == asked.id }
            return thread != nil
        }
        let started = try XCTUnwrap(thread)
        // Writing in it followed it; the bell unfollows.
        let bell = app.buttons["follow-thread"]
        try require(bell, timeout: 10)
        try await waitUntil { bell.label == "Unfollow" }
        keep(app, "23 thread followed")
        bell.tap()
        try await waitUntil { bell.label == "Follow" }
        try await waitUntil { try await mine.thread(id: started.id).thread.following == false }

        // Back in the channel, its threads list it.
        app.buttons["back"].tap()
        let threads = app.buttons["threads"]
        try require(threads, timeout: 5)
        threads.tap()
        let row = app.buttons["thread-row-\(started.name)"]
        try require(row, "the threads list has it", timeout: 5)
        keep(app, "24 threads")
        row.tap()
        try require(app.staticTexts["on it"], "a row opens its thread", timeout: 10)
    }

    /// The composer's "+" creates a poll; voting shows the results; its author ends it.
    func testCreateVoteAndEndAPoll() async throws {
        let tag = String(UUID().uuidString.prefix(6)).lowercased()
        let maya = try await Peer.signIn("maya", server: server)
        defer { maya.gateway.stop() }
        let me = try await APIClient(baseURL: server).signInLocally(username: "pat\(tag)")
        let general = try await maya.ownerMakesChannel("poll\(tag)", server: server)
        let question = "Lunch \(tag)?"

        let app = launch(token: me.token, open: "poll\(tag)")
        try require(app.buttons["attach"], timeout: 15)
        app.buttons["attach"].tap()
        let create = app.buttons["Create poll"]
        try require(create, "the + offers Create poll in a channel", timeout: 5)
        create.tap()
        let questionField = field(app, "poll-question")
        try require(questionField, "Create poll opens", timeout: 5)
        questionField.tap()
        questionField.typeText(question)
        for (index, answer) in ["Tacos", "Ramen"].enumerated() {
            let answerField = field(app, "poll-answer-field-\(index)")
            answerField.tap()
            answerField.typeText(answer)
        }
        keep(app, "25 create poll")
        app.buttons["poll-post"].tap()

        let poll = try await maya.message(containing: question, in: general)
        XCTAssertEqual(poll.poll?.answers, ["Tacos", "Ramen"])
        let tacos = app.buttons["poll-answer-0"]
        try require(tacos, "the poll shows", timeout: 10)
        tacos.tap()
        app.buttons["poll-vote"].tap()
        try require(app.buttons["Remove vote"], "voting shows the results", timeout: 10)
        keep(app, "26 poll voted")

        // Its author ends it, asked first.
        app.buttons["poll-end"].tap()
        let confirm = app.alerts["End poll"].buttons["End poll"]
        try require(confirm, timeout: 5)
        confirm.tap()
        try await waitUntil { try await maya.api.messages(channelId: general.id).items.first { $0.id == poll.id }?.poll?.ended == true }
        let ended = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Ended'")).firstMatch
        try require(ended, "the card says it ended", timeout: 10)
    }

    /// Search narrowed to one person's messages; its result opens the channel at the message,
    /// further back than the newest page.
    func testSearchWithAFilterOpensTheResultInPlace() async throws {
        let tag = String(UUID().uuidString.prefix(6)).lowercased()
        let maya = try await Peer.signIn("maya", server: server)
        defer { maya.gateway.stop() }
        let tim = try await Peer.signIn("tim", server: server)
        defer { tim.gateway.stop() }
        let me = try await APIClient(baseURL: server).signInLocally(username: "lee\(tag)")
        let place = try await maya.ownerMakesChannel("deep\(tag)", server: server)
        try await maya.say("needle \(tag) from maya", in: place)
        try await tim.say("needle \(tag) from tim", in: place)
        // More than a page after them: the result is further back than the channel's newest page.
        for index in 0..<55 { XCTAssertTrue(maya.gateway.send(.sendMessage(channelId: place.id, content: "filler \(index) \(tag)"))) }
        _ = try await maya.message(containing: "filler 54 \(tag)", in: place)

        let app = launch(token: me.token)
        let search = app.buttons["search"]
        try require(search, timeout: 15)
        search.tap()
        let fieldBox = app.textFields["search-field"]
        try require(fieldBox, timeout: 5)
        fieldBox.typeText("needle \(tag)")
        let results = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'result-'"))
        try await waitUntil { results.count == 2 }

        // From maya: only hers.
        app.buttons["filter-from"].tap()
        let who = field(app, "filter-search")
        who.tap()
        who.typeText("maya")
        let mayaOption = app.buttons["filter-option-maya"]
        try require(mayaOption, "From lists people", timeout: 5)
        mayaOption.tap()
        try await waitUntil { results.count == 1 }
        try require(app.buttons["filter-tag-from"], "the filter shows as a tag", timeout: 5)
        keep(app, "27 search filtered")

        results.firstMatch.tap()
        let found = app.staticTexts["needle \(tag) from maya"]
        try await hittable(found, "the result opens its channel at the message", timeout: 15)
        keep(app, "28 jumped")
    }

    /// The viewer goes through the channel's pictures with a swipe, and offers Save; a message's
    /// Open image opens it at that message's picture.
    func testTheViewerGoesThroughTheChannelsPictures() async throws {
        let tag = String(UUID().uuidString.prefix(6)).lowercased()
        let maya = try await Peer.signIn("maya", server: server)
        defer { maya.gateway.stop() }
        let me = try await APIClient(baseURL: server).signInLocally(username: "kim\(tag)")
        let place = try await maya.ownerMakesChannel("pics\(tag)", server: server)
        try await maya.share(TestMedia.png(), as: "first-\(tag).png", type: "image/png", saying: "one \(tag)", in: place)
        try await maya.share(TestMedia.png(), as: "second-\(tag).png", type: "image/png", saying: "two \(tag)", in: place)

        let app = launch(token: me.token, open: "pics\(tag)")
        let first = app.buttons["Open image: first-\(tag).png"]
        try require(first, timeout: 15)
        first.tap()
        let position = app.staticTexts["viewer-position"]
        try require(position, "the viewer counts the channel's pictures", timeout: 5)
        XCTAssertEqual(position.label, "1 of 2")
        try require(app.buttons["viewer-save"], "it offers Save", timeout: 10)
        keep(app, "29 viewer")
        app.swipeLeft()
        try await waitUntil { position.label == "2 of 2" }
        try await closeViewer(app)

        // The second message's sheet opens the same viewer, at its own picture.
        try openActions(on: app.staticTexts["two \(tag)"], in: app)
        app.buttons["action-Open image"].tap()
        try require(position, "Open image opens the viewer", timeout: 5)
        XCTAssertEqual(position.label, "2 of 2")
        try await closeViewer(app)
    }

    /// The composer's picker sends a sticker and a GIF at once, on their own.
    func testStickersAndGifsGoOutFromThePicker() async throws {
        let tag = String(UUID().uuidString.prefix(6)).lowercased()
        let maya = try await Peer.signIn("maya", server: server)
        defer { maya.gateway.stop() }
        let owner = try await Owner.of(maya, server: server)
        let place = try await maya.ownerMakesChannel("expr\(tag)", server: server)
        let sticker = try await owner.addSticker(named: "wave\(tag)", server: server)
        let me = try await APIClient(baseURL: server).signInLocally(username: "ash\(tag)")

        let app = launch(token: me.token, open: "expr\(tag)")
        let picker = app.buttons["expressions"]
        try require(picker, timeout: 15)
        picker.tap()
        app.buttons["picker-Stickers"].tap()
        let tile = app.buttons["sticker-wave\(tag)"]
        try require(tile, "the community's sticker is offered", timeout: 10)
        keep(app, "30 stickers")
        tile.tap()
        try await waitUntil { try await maya.api.messages(channelId: place.id).items.contains { $0.content == "<sticker:\(sticker)>" } }

        picker.tap()
        app.buttons["picker-GIFs"].tap()
        let gif = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'gif-' AND NOT identifier BEGINSWITH 'gif-star-'")).firstMatch
        try require(gif, "GIFs trend", timeout: 10)
        keep(app, "31 gifs")
        gif.tap()
        try await waitUntil { try await maya.api.messages(channelId: place.id).items.contains { $0.content.hasPrefix("https://gifs.invalid/gifs/") } }
    }

    /// What was being written stays over leaving the channel and relaunching; a channel with
    /// messages never read opens on the New divider.
    func testDraftsLastAndTheNewDividerMarksTheUnread() async throws {
        let tag = String(UUID().uuidString.prefix(6)).lowercased()
        let maya = try await Peer.signIn("maya", server: server)
        defer { maya.gateway.stop() }
        let me = try await APIClient(baseURL: server).signInLocally(username: "joy\(tag)")
        let place = try await maya.ownerMakesChannel("new\(tag)", server: server)

        // Read once (a message arriving while it is open is read at once; the server counts what
        // came before someone's first read as read), then three more come while the app is closed.
        let first = launch(token: me.token, open: "new\(tag)")
        try require(first.buttons["attach"], timeout: 15)
        try await Task.sleep(for: .seconds(1))
        try await maya.say("read \(tag)", in: place)
        try require(first.staticTexts["read \(tag)"], timeout: 15)
        let mine = APIClient(baseURL: server).signedIn(as: me.token)
        try await waitUntil { try await mine.readStates().first { $0.channelId == place.id }?.lastReadMessageId != nil }
        first.terminate()
        for index in 0..<3 { try await maya.say("unread \(index) \(tag)", in: place) }

        let app = launch(token: me.token, open: "new\(tag)")
        try require(app.staticTexts["unread 2 \(tag)"], timeout: 15)
        try require(app.descendants(matching: .any)["unread-divider"], "what came since it was read is marked New", timeout: 5)
        keep(app, "32 new divider")

        let composer = field(app, "composer")
        composer.tap()
        composer.typeText("half a thought \(tag)")
        // Away to general from the channel bar's menu: Home's chat swaps in place.
        let bar = app.buttons["channel-menu"]
        bar.tap()
        let find = field(app, "find-channel")
        try require(find, "the channel menu drops", timeout: 5)
        find.tap()
        find.typeText("general")
        let general = app.buttons["menu-channel-general"]
        try require(general, "the menu finds general", timeout: 5)
        general.tap()
        try await waitUntil { bar.label == "general" }

        // A relaunch: the draft is there.
        // The draft settles on disk, as it does a moment after typing stops.
        try await Task.sleep(for: .seconds(1))
        app.terminate()
        let again = launch(token: me.token, open: "new\(tag)")
        let restored = field(again, "composer")
        try require(restored, timeout: 15)
        try await waitUntil { (restored.value as? String) == "half a thought \(tag)" }
    }

    // MARK: Helpers

    private func launch(token: String, open channel: String? = nil) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxServerURL", server.absoluteString, "-FluxDevToken", token]
        if let channel { app.launchArguments += ["-FluxOpen", channel] }
        app.launch()
        return app
    }

    /// A field by its identifier, one line or several, once it shows (at most five seconds).
    private func field(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        let deadline = Date().addingTimeInterval(5)
        while Date() < deadline {
            if app.textViews[id].exists { return app.textViews[id] }
            if app.textFields[id].exists { return app.textFields[id] }
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        }
        return app.textFields[id]
    }

    /// Whatever carries this label: a mark or a word made of an icon and a text.
    private func labeled(_ app: XCUIApplication, _ label: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
    }

    /// Close, again until the viewer has gone (a tap as a swipe between pictures settles can miss).
    private func closeViewer(_ app: XCUIApplication) async throws {
        let close = app.buttons["viewer-close"]
        for _ in 0..<3 where close.exists {
            close.tap()
            for _ in 0..<20 where close.exists { try await Task.sleep(for: .milliseconds(100)) }
        }
        XCTAssertFalse(close.exists, "the viewer closes")
    }

    /// A long press until the sheet shows (a press during a scroll's settling can miss).
    private func openActions(on element: XCUIElement, in app: XCUIApplication) throws {
        let sheet = app.buttons["more-reactions"]
        for _ in 0..<3 where !sheet.exists {
            element.press(forDuration: 0.6)
            _ = sheet.waitForExistence(timeout: 3)
        }
        try require(sheet, "the actions sheet opens", timeout: 2)
    }

    private func hittable(_ element: XCUIElement, _ what: String, timeout: TimeInterval = 5) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if element.exists, element.isHittable { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTFail(what)
        throw Missing()
    }

    private func require(_ element: XCUIElement, _ what: String = "", timeout: TimeInterval) throws {
        guard element.waitForExistence(timeout: timeout) else {
            XCTFail(what.isEmpty ? "\(element) never appeared" : what)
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

    private func waitUntil(_ seconds: Double = 10, _ condition: () async throws -> Bool) async throws {
        let deadline = Date().addingTimeInterval(seconds)
        while try await !condition() {
            guard Date() < deadline else { return XCTFail("timed out") }
            try await Task.sleep(for: .milliseconds(200))
        }
    }
}

/// The community's owner, signed in by name as a development server lets anyone: they pin,
/// delete anyone's message and add stickers.
@MainActor
struct Owner {
    let api: APIClient
    let token: String
    let name: String
    let serverId: String

    static func of(_ peer: Peer, server: URL) async throws -> Owner {
        let servers = try await peer.api.servers()
        let community = try XCTUnwrap(servers.first)
        let members = try await peer.api.members(serverId: community.id)
        let owner = try XCTUnwrap(members.first { $0.role == "owner" })
        let signedIn = try await APIClient(baseURL: server).signInLocally(username: owner.username)
        return Owner(api: APIClient(baseURL: server).signedIn(as: signedIn.token), token: signedIn.token,
                     name: owner.displayName, serverId: community.id)
    }

    /// A sticker of the community's, from a picture: its id.
    func addSticker(named name: String, server: URL) async throws -> String {
        let file = FileManager.default.temporaryDirectory.appending(path: "\(name).png")
        try TestMedia.png().write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let uploaded = try await api.upload(file: file, filename: "\(name).png", contentType: "image/png")
        var request = URLRequest(url: server.appending(path: "api/servers/\(serverId)/stickers"))
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["name": name, "attachmentId": uploaded.id])
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        XCTAssertTrue((200..<300).contains(status), String(decoding: data, as: UTF8.self))
        let made = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        return try XCTUnwrap(made["id"] as? String)
    }
}

@MainActor
extension XCUIElement {
    /// Waits (at most three seconds) until this stops moving. A press is aimed where the element
    /// was when it was found; one made while a row grows, a list settles or a keyboard comes lands
    /// on whatever is there by the time the finger is down.
    func settle(timeout: TimeInterval = 3) {
        let deadline = Date().addingTimeInterval(timeout)
        var last = frame
        while Date() < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.3))
            let now = frame
            if now == last { return }
            last = now
        }
    }
}
