import FluxProtocol
import XCTest

/// The app end to end, against a private dev stack (ios/scripts/devstack.sh): Athion sign-in
/// through the real sign-in sheet (the fake Athion approves on page load), the channel list,
/// history, sending, and another person's message and reactions arriving live. That person,
/// maya, is driven from here over the same REST and gateway the app uses.
@MainActor
final class SignInAndChatTests: XCTestCase {
    let server = URL(string: ProcessInfo.processInfo.environment["FLUX_TEST_SERVER"] ?? "http://127.0.0.1:5250")!

    @MainActor
    func testSignInWithAthionThenChat() async throws {
        let tag = String(UUID().uuidString.prefix(6))
        let maya = try await Peer.signIn("maya", server: server)
        defer { maya.gateway.stop() }
        let general = try await maya.channel(named: "general")
        try await maya.say("Morning, everyone \(tag)", in: general)

        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxServerURL", server.absoluteString]
        app.launch()
        XCTAssertTrue(app.staticTexts["Sign in to Flux"].waitForExistence(timeout: 10))
        keep(app, "1 sign in")

        app.buttons["Sign in with Athion"].tap()
        // The system asks before a sign-in sheet that shares Safari's cookies ("“Flux” Wants to
        // Use “127.0.0.1” to Sign In"). Which process draws the question has moved between iOS
        // versions, so each is looked in.
        XCTAssertTrue(tapContinue(in: [app, XCUIApplication(bundleIdentifier: "com.apple.springboard"),
                                       XCUIApplication(bundleIdentifier: "com.apple.SafariViewService")]),
                      "the system asks to open the sign-in sheet")

        // The app opens on Home, general among the channels with its newest message.
        let channel = app.buttons["channel-general"]
        XCTAssertTrue(channel.waitForExistence(timeout: 30), "the sheet closes and Home shows once Athion approves")
        keep(app, "2 home")

        channel.tap()
        XCTAssertTrue(app.staticTexts["Morning, everyone \(tag)"].waitForExistence(timeout: 10), "history loads")
        keep(app, "3 history")

        // Sending: the message shows once the server sends it back.
        let mine = "Hello from the phone \(tag)"
        let composer = app.textViews["composer"].exists ? app.textViews["composer"] : app.textFields["composer"]
        composer.tap()
        composer.typeText(mine)
        app.buttons["send"].tap()
        XCTAssertTrue(app.staticTexts[mine].waitForExistence(timeout: 10), "the sent message comes back")

        // Someone else's message and reaction arrive live.
        try await maya.say("Hi phone \(tag)", in: general)
        XCTAssertTrue(app.staticTexts["Hi phone \(tag)"].waitForExistence(timeout: 10), "a live message arrives")
        let sent = try await maya.message(containing: mine, in: general)
        try await maya.react("🔥", to: sent)
        let fire = app.buttons["reaction-\(sent.id)-🔥"]
        XCTAssertTrue(fire.waitForExistence(timeout: 10), "a live reaction arrives")
        await expect(fire, label: "🔥, 1 reaction")

        // Adding to it, and reacting from the long-press sheet.
        fire.tap()
        await expect(fire, label: "🔥, 2 reactions, including yours")
        app.staticTexts[mine].press(forDuration: 0.6)
        let thumbs = app.buttons["React with 👍"]
        XCTAssertTrue(thumbs.waitForExistence(timeout: 5), "the long-press sheet offers reactions")
        keep(app, "4 reactions sheet")
        thumbs.tap()
        let thumbsChip = app.buttons["reaction-\(sent.id)-👍"]
        XCTAssertTrue(thumbsChip.waitForExistence(timeout: 10))
        await expect(thumbsChip, label: "👍, 1 reaction, including yours")

        // The server holds what the app showed.
        try await waitUntil {
            let reactions = try await maya.api.messages(channelId: general.id).reactions.filter { $0.messageId == sent.id }
            return Set(reactions.map(\.emoji)) == ["🔥", "👍"] && reactions.count == 3
        }
        keep(app, "5 chat")
    }

    /// Replying to a channel's message goes into its thread, as on the desktop: the long-press
    /// sheet's Reply in thread starts one from the message, whose first message is the reply. In
    /// the thread, Reply quotes inline; then editing and deleting your own message.
    func testReplyInThreadEditAndDelete() async throws {
        let tag = String(UUID().uuidString.prefix(6))
        let maya = try await Peer.signIn("maya", server: server)
        defer { maya.gateway.stop() }
        let me = try await APIClient(baseURL: server).signInLocally(username: "rae\(tag.lowercased())")
        let general = try await maya.channel(named: "general")
        let question = "Who has the keys \(tag)?"
        try await maya.say(question, in: general)
        let asked = try await maya.message(containing: question, in: general)

        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxServerURL", server.absoluteString,
                                "-FluxDevToken", me.token, "-FluxOpen", "general"]
        app.launch()
        XCTAssertTrue(app.staticTexts[question].waitForExistence(timeout: 15))

        // Reply in thread: the new thread's page, with the message at its top and the composer ready.
        app.staticTexts[question].press(forDuration: 0.6)
        app.buttons["action-Reply in thread"].tap()
        XCTAssertTrue(app.textFields["thread-name"].waitForExistence(timeout: 5), "the new thread opens")
        keep(app, "6 new thread")
        let composer = app.textViews["composer"].exists ? app.textViews["composer"] : app.textFields["composer"]
        composer.tap()
        composer.typeText("I do")
        app.buttons["send"].tap()
        // The thread starts from the question, and the reply is its first message.
        var thread: ChatThread?
        try await waitUntil {
            thread = try await maya.api.threads(serverId: general.serverId).first { $0.starterMessageId == asked.id }
            return thread != nil
        }
        let started = try XCTUnwrap(thread)
        XCTAssertEqual(started.name, "Who has the keys \(tag)?")
        let first = try await maya.message(containing: "I do", inChannel: started.id)
        XCTAssertEqual(first.senderId, me.user.id)
        XCTAssertTrue(app.staticTexts["I do"].waitForExistence(timeout: 10), "the thread shows its first message")
        XCTAssertTrue(app.buttons["back"].exists, "the thread has its way back to general")
        keep(app, "7 thread")

        // Edit: the field takes the message's own text. The thread's page has just taken over
        // from the new thread's, and its keyboard is still coming.
        app.staticTexts["I do"].settle()
        app.staticTexts["I do"].press(forDuration: 0.6)
        app.buttons["action-Edit message"].tap()
        XCTAssertEqual(composer.value as? String, "I do")
        composer.typeText(", by the door")
        app.buttons["send"].tap()
        // "(edited)" follows the text in the same line.
        let edited = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "I do, by the door")).firstMatch
        XCTAssertTrue(edited.waitForExistence(timeout: 10))
        XCTAssertTrue(edited.label.hasSuffix("(edited)"))
        try await waitUntil {
            try await maya.api.messages(channelId: started.id).items.first { $0.id == first.id }?.content == "I do, by the door"
        }

        // In a thread, Reply quotes inline.
        edited.press(forDuration: 0.6)
        app.buttons["action-Reply"].tap()
        XCTAssertTrue(app.buttons["Cancel reply"].waitForExistence(timeout: 5), "the reply bar shows")
        composer.tap()
        composer.typeText("and the spare")
        app.buttons["send"].tap()
        let reply = try await maya.message(containing: "> @rae\(tag.lowercased()): I do, by the door\nand the spare", inChannel: started.id)

        // Delete: asked first, then gone for everyone.
        let spare = app.staticTexts["and the spare"]
        XCTAssertTrue(spare.waitForExistence(timeout: 10))
        spare.press(forDuration: 0.6)
        app.buttons["action-Delete message"].tap()
        let confirm = app.alerts["Delete message"].buttons["Delete"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), "deleting asks first")
        keep(app, "8 delete")
        for _ in 0..<20 where !confirm.isHittable { try await Task.sleep(for: .milliseconds(100)) }
        confirm.tap()
        let gone = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: spare)
        await fulfillment(of: [gone], timeout: 10)
        try await waitUntil {
            try await !maya.api.messages(channelId: started.id).items.contains { $0.id == reply.id }
        }

        // Back to general, where the question carries the thread's card.
        app.buttons["back"].tap()
        XCTAssertTrue(app.buttons["thread-card-Who has the keys \(tag)?"].waitForExistence(timeout: 10), "the card hangs under the question")
        keep(app, "8b card")
    }

    /// Home: who is on (maya among the faces, her card a tap away), the room she is in under Live
    /// now with its sheet, and general under Recent with her mention of you. A channel opens over
    /// Home and back returns; the header's name switches channel in place; its faces open the
    /// people sheet; Home's @ lists the mention, which opens its channel.
    func testHomeChannelsAndPeople() async throws {
        let tag = String(UUID().uuidString.prefix(6)).lowercased()
        let maya = try await Peer.signIn("maya", server: server)
        defer { maya.gateway.stop() }
        let me = try await APIClient(baseURL: server).signInLocally(username: "rae\(tag)")
        let general = try await maya.channel(named: "general")
        // A second channel to switch to, made by the server's owner; and a room maya is in.
        let side = try await maya.ownerMakesChannel("side\(tag)", server: server)
        let den = try await maya.makeRoom("Den \(tag)")
        let call = try await maya.join(den)
        defer { call.cancel(with: .goingAway, reason: nil) }
        try await maya.say("@rae\(tag) home \(tag)", in: general)

        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxServerURL", server.absoluteString,
                                "-FluxDevToken", me.token]
        app.launch()

        // Home: the faces, the live room, and general with what maya said.
        try require(app.descendants(matching: .any)["online-strip"], "Home shows who is on", timeout: 15)
        try require(app.buttons["live-Den \(tag)"], "the room maya is in is live", timeout: 10)
        let recent = app.buttons["channel-general"]
        try require(recent, "Recent lists general", timeout: 10)
        try await waitUntil { (recent.value as? String)?.contains("home \(tag)") == true }
        keep(app, "14 home")

        // maya's face opens her card.
        let face = app.buttons["online-maya"]
        try await hittable(face, "maya is among the faces")
        face.tap()
        let card = app.staticTexts.matching(NSPredicate(format: "label ==[c] 'Member since'")).firstMatch
        try require(card, "her card opens", timeout: 5)
        close(sheetHolding: card)
        try await hittable(face, "the card closes")

        // The live room's sheet says who is in it.
        app.buttons["live-Den \(tag)"].tap()
        let here = app.staticTexts["1 here"]
        try require(here, "the room's sheet opens", timeout: 5)
        keep(app, "15 room")
        close(sheetHolding: here)
        try await hittable(recent, "the room's sheet closes")

        // A channel opens over Home, and back returns.
        recent.tap()
        let line = app.staticTexts["@rae\(tag) home \(tag)"]
        try require(line, "general opens", timeout: 10)
        app.buttons["back"].tap()
        try await hittable(recent, "back comes to Home")

        // The header's name switches channel in place; back still comes to Home.
        recent.tap()
        try require(line, timeout: 10)
        app.buttons["channel-menu"].tap()
        let other = app.buttons["menu-channel-\(side.name)"]
        try require(other, "the channel menu drops", timeout: 5)
        keep(app, "16 channel menu")
        other.tap()
        try await waitUntil { app.buttons["channel-menu"].label == side.name }
        XCTAssertFalse(line.exists, "general's messages are gone")

        // Its faces open the people sheet, maya in the room's section.
        app.buttons["people"].tap()
        let person = app.buttons["people-maya"]
        try require(person, "the people sheet opens", timeout: 5)
        keep(app, "17 people")
        close(sheetHolding: person)
        app.buttons["back"].tap()
        try await hittable(recent, "back on Home")

        // Home's @ lists the mention, which opens its channel.
        app.buttons["home-mentions"].tap()
        let mention = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "home \(tag)")).firstMatch
        try require(mention, "Mentions lists it", timeout: 10)
        keep(app, "18 mentions")
        mention.tap()
        try await hittable(line, "a mention opens its channel")

        // You has sign-out.
        app.buttons["back"].tap()
        app.buttons["back"].tap()
        try await hittable(app.buttons["tab-you"], "back on Home")
        app.buttons["tab-you"].tap()
        try require(app.buttons["sign-out"], "You has sign-out", timeout: 5)
    }

    /// Recent leaves out a channel nobody has written in; its last row goes to the Channels tab,
    /// which lists every channel. Its field finds one by name as it is typed, a category folds with
    /// a tap on its name and stays folded the next time, and a channel opens over the tab.
    func testChannelsTabFindsAndFolds() async throws {
        let tag = String(UUID().uuidString.prefix(6)).lowercased()
        let maya = try await Peer.signIn("maya", server: server)
        defer { maya.gateway.stop() }
        let me = try await APIClient(baseURL: server).signInLocally(username: "rae\(tag)")
        let category = try await maya.ownerMakesChannel("shelf\(tag)", type: "category", server: server)
        let quiet = try await maya.ownerMakesChannel("quiet\(tag)", in: category, server: server)
        let general = try await maya.channel(named: "general")
        try await maya.say("tidying up \(tag)", in: general)

        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxServerURL", server.absoluteString,
                                "-FluxDevToken", me.token]
        app.launch()

        // Recent: general, written in today, but not the channel nobody has written in.
        try require(app.buttons["channel-general"], "Recent lists general", timeout: 15)
        XCTAssertFalse(app.buttons["channel-\(quiet.name)"].exists, "a quiet channel isn't recent")
        let all = app.buttons["all-channels"]
        try require(all, "Recent ends with the way to every channel", timeout: 5)
        all.tap()

        // The Channels tab lists it under its category.
        let row = app.buttons["list-channel-\(quiet.name)"]
        try require(row, "the Channels tab lists every channel", timeout: 5)
        XCTAssertTrue(app.buttons["list-channel-general"].exists)
        keep(app, "19 channels tab")

        // The field finds it as it is typed.
        let find = app.textFields["find-channel"]
        find.tap()
        find.typeText("quiet\(tag)")
        try await waitUntil { !app.buttons["list-channel-general"].exists }
        XCTAssertTrue(row.exists, "the channel called that stays")
        keep(app, "20 channels found")
        app.buttons["Clear"].tap()
        try require(app.buttons["list-channel-general"], "clearing the field lists them all again", timeout: 5)

        // Its category folds with a tap on its name, and opens again.
        let shelf = app.buttons["list-category-\(category.name)"]
        reveal(shelf, in: app)
        try await hittable(shelf, "the category's name shows")
        shelf.tap()
        try await waitUntil { !row.exists }
        XCTAssertEqual(shelf.value as? String, "collapsed")
        keep(app, "21 folded")

        // Folded the next time too.
        app.terminate()
        app.launchArguments = ["-FluxSilent", "YES", "-FluxServerURL", server.absoluteString, "-FluxDevToken", me.token,
                               "-FluxTab", "channels"]
        app.launch()
        try require(shelf, "the Channels tab again", timeout: 15)
        XCTAssertEqual(shelf.value as? String, "collapsed", "the category stays folded")
        reveal(shelf, in: app)
        shelf.tap()
        try require(row, "and opens again", timeout: 5)
        reveal(row, in: app)

        // A channel opens over the tab, and back returns to it.
        row.tap()
        try await waitUntil { app.buttons["channel-menu"].exists && app.buttons["channel-menu"].label == quiet.name }
        app.buttons["back"].tap()
        try await hittable(row, "back comes to the Channels tab")
    }

    /// Scrolls the list until the element is on screen.
    private func reveal(_ element: XCUIElement, in app: XCUIApplication) {
        for _ in 0..<4 where !(element.exists && element.isHittable) {
            app.swipeUp(velocity: .slow)
        }
    }

    /// Drags a sheet down by a point well inside it, as a thumb closes one (a swipe on a small
    /// label is too short, and one above the sheet lands on what it dims, which keeps it).
    private func close(sheetHolding element: XCUIElement) {
        let grip = element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).withOffset(CGVector(dx: 0, dy: -40))
        grip.press(forDuration: 0.05, thenDragTo: grip.withOffset(CGVector(dx: 0, dy: 500)), withVelocity: .fast,
                   thenHoldForDuration: 0)
    }

    private func hittable(_ element: XCUIElement, _ what: String, timeout: TimeInterval = 5) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if element.exists, element.isHittable {
                // The columns settle before the next touch: a tap mid-slide lands where the
                // button is going, not where it is.
                try await Task.sleep(for: .milliseconds(600))
                return
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTFail(what)
        throw Missing()
    }

    /// Files open where they should: a photo full screen, a document in Quick Look, a video in
    /// the system player (muted: -FluxSilent). Typing @ offers people; search finds a message and
    /// opens its channel.
    func testFilesSuggestionsAndSearch() async throws {
        let tag = String(UUID().uuidString.prefix(6)).lowercased()
        let maya = try await Peer.signIn("maya", server: server)
        defer { maya.gateway.stop() }
        let me = try await APIClient(baseURL: server).signInLocally(username: "rae\(tag)")
        let general = try await maya.channel(named: "general")
        try await maya.share(TestMedia.png(), as: "photo-\(tag).png", type: "image/png", saying: "a photo \(tag)", in: general)
        try await maya.share(TestMedia.pdf(), as: "plan-\(tag).pdf", type: "application/pdf", saying: "the plan \(tag)", in: general)
        try await maya.share(try await TestMedia.clip(), as: "clip-\(tag).mp4", type: "video/mp4", saying: "a clip \(tag)", in: general)
        try await maya.say("react to this \(tag)", in: general)
        let plain = try await maya.message(containing: "react to this \(tag)", in: general)

        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxServerURL", server.absoluteString,
                                "-FluxDevToken", me.token, "-FluxOpen", "general"]
        app.launch()

        // The photo, full screen, and back.
        let photo = app.buttons["Open image: photo-\(tag).png"]
        try require(photo, timeout: 15)
        photo.tap()
        try require(app.buttons["viewer-close"], "the viewer opens", timeout: 5)
        keep(app, "9 photo")
        app.buttons["viewer-close"].tap()
        try require(photo, timeout: 5)

        // The whole emoji picker, from the actions sheet: search, and react.
        // A message of text alone, the newest, so the press lands on nothing but it.
        let caption = app.staticTexts["react to this \(tag)"]
        try require(caption, timeout: 5)
        let more = app.buttons["more-reactions"]
        for _ in 0..<3 where !more.exists {
            caption.press(forDuration: 0.6)
            _ = more.waitForExistence(timeout: 3)
        }
        try require(more, "the actions sheet opens", timeout: 2)
        more.tap()
        let emojiSearch = app.textFields["emoji-search"]
        try require(emojiSearch, "the picker opens", timeout: 5)
        emojiSearch.tap()
        emojiSearch.typeText("taco")
        try require(app.buttons["Taco"], "the search finds it", timeout: 5)
        app.buttons["Taco"].tap()
        try require(app.buttons["reaction-\(plain.id)-\u{1F32E}"], "the reaction shows", timeout: 10)

        // The document, in Quick Look.
        let plan = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "plan-\(tag).pdf")).firstMatch
        try require(plan, timeout: 5)
        plan.tap()
        // Quick Look's own close button (an X since iOS 26, "Done" before).
        let close = app.buttons["QLOverlayDoneButtonAccessibilityIdentifier"]
        try require(close, "Quick Look opens", timeout: 10)
        keep(app, "10 document")
        close.tap()

        // The video, in the system player.
        let clip = app.buttons["Play video: clip-\(tag).mp4"]
        try require(clip, timeout: 5)
        clip.tap()
        // The player covers the list: the tile can't be reached until it closes.
        let shown = expectation(for: NSPredicate(format: "hittable == false"), evaluatedWith: clip)
        await fulfillment(of: [shown], timeout: 10)
        keep(app, "11 video")
        app.swipeDown(velocity: .fast)
        try require(clip, timeout: 10)
        let back = expectation(for: NSPredicate(format: "hittable == true"), evaluatedWith: clip)
        await fulfillment(of: [back], timeout: 10)

        // @ offers the people it could be; a tap writes the name.
        let composer = app.textViews["composer"].exists ? app.textViews["composer"] : app.textFields["composer"]
        composer.tap()
        composer.typeText("@may")
        let suggestion = app.buttons["suggestion-@maya"]
        try require(suggestion, "maya is suggested", timeout: 5)
        keep(app, "12 suggestion")
        suggestion.tap()
        XCTAssertEqual(composer.value as? String, "@maya ")

        // Search, from Home's header, finds the plan and opens its channel.
        app.buttons["back"].tap()
        try require(app.buttons["search"], "back on Home", timeout: 5)
        app.buttons["search"].tap()
        let field = app.textFields["search-field"]
        try require(field, timeout: 5)
        field.typeText("plan \(tag)")
        let found = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'result-'")).firstMatch
        try require(found, "search finds it", timeout: 10)
        keep(app, "13 search")
        found.tap()
        try require(app.staticTexts["the plan \(tag)"], "the result opens its channel", timeout: 10)
    }

    override func setUp() {
        continueAfterFailure = false
        // After sign-in the system asks once whether Flux may notify; in a new simulator that
        // question can stand over the screen these tests use.
        addUIInterruptionMonitor(withDescription: "Notifications") { alert in
            guard alert.buttons["Allow"].exists else { return false }
            alert.buttons["Allow"].tap()
            return true
        }
    }

    private func tapContinue(in apps: [XCUIApplication], timeout: TimeInterval = 15) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            for candidate in apps {
                let button = candidate.buttons["Continue"]
                if button.exists, button.isHittable {
                    button.tap()
                    return true
                }
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        return false
    }

    private func expect(_ element: XCUIElement, label: String, timeout: TimeInterval = 10) async {
        let changed = expectation(for: NSPredicate(format: "label == %@", label), evaluatedWith: element)
        await fulfillment(of: [changed], timeout: timeout)
    }

    /// Waits for `element`, and ends the test if it never comes.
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

/// Another person, signed in on a development server (its auth secret starts with `test-`).
@MainActor
struct Peer {
    let api: APIClient
    let gateway: Gateway
    let token: String

    static func signIn(_ name: String, server: URL) async throws -> Peer {
        let anonymous = APIClient(baseURL: server)
        let signedIn = try await anonymous.signInLocally(username: name)
        let api = anonymous.signedIn(as: signedIn.token)
        let gateway = Gateway(url: api.gatewayURL, token: signedIn.token)
        gateway.start()
        let deadline = Date().addingTimeInterval(10)
        while !gateway.isConnected, Date() < deadline {
            try await Task.sleep(for: .milliseconds(50))
        }
        return Peer(api: api, gateway: gateway, token: signedIn.token)
    }

    /// A text channel, made by the server's owner (signed in by name, as the development server
    /// lets anyone), since only admins make channels.
    func ownerMakesChannel(_ name: String, type: String = "text", in category: Channel? = nil, server: URL) async throws -> Channel {
        let servers = try await api.servers()
        let community = try XCTUnwrap(servers.first)
        let members = try await api.members(serverId: community.id)
        let owner = try XCTUnwrap(members.first { $0.role == "owner" })
        let signedIn = try await APIClient(baseURL: server).signInLocally(username: owner.username)
        var body: [String: Any] = ["name": name, "type": type]
        if let category { body["parentId"] = category.id }
        return try await post("/api/servers/\(community.id)/channels", body, token: signedIn.token)
    }

    /// A room of maya's own (any member may open one).
    func makeRoom(_ name: String) async throws -> Channel {
        let servers = try await api.servers()
        let community = try XCTUnwrap(servers.first)
        return try await post("/api/servers/\(community.id)/channels", ["name": name, "type": "voice", "isRoom": true], token: token)
    }

    /// In the room on a socket of its own, as a call's client says so, until it is cancelled.
    func join(_ room: Channel) async throws -> URLSessionWebSocketTask {
        var request = URLRequest(url: api.gatewayURL)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let socket = URLSession.shared.webSocketTask(with: request)
        socket.resume()
        let join: [String: Any] = ["type": "voice_state_update", "channelId": room.id, "action": "join", "e2ee": 1]
        let text = String(decoding: try JSONSerialization.data(withJSONObject: join), as: UTF8.self)
        try await socket.send(.string(text))
        // The server takes the join once the socket is up; a moment for it to land.
        try await Task.sleep(for: .milliseconds(800))
        return socket
    }

    private func post(_ path: String, _ body: [String: Any], token: String) async throws -> Channel {
        var request = URLRequest(url: api.baseURL.appending(path: path))
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 201, String(decoding: data, as: UTF8.self))
        return try JSONDecoder().decode(Channel.self, from: data)
    }

    func channel(named name: String) async throws -> Channel {
        let servers = try await api.servers()
        let server = try XCTUnwrap(servers.first)
        let channels = try await api.channels(serverId: server.id)
        let channel = try XCTUnwrap(channels.first { $0.name == name })
        gateway.send(.joinChannel(channelId: channel.id))
        return channel
    }

    /// Waits until the server has the message. The gateway runs on the main actor, as these tests
    /// do, and a UI wait blocks it: what isn't awaited here would only go out after that wait.
    func say(_ text: String, in channel: Channel) async throws {
        XCTAssertTrue(gateway.send(.sendMessage(channelId: channel.id, content: text)))
        _ = try await message(containing: text, in: channel)
    }

    /// Uploads a file and says `text` with it, waiting until the server has the message.
    @discardableResult
    func share(_ data: Data, as name: String, type: String, saying text: String, in channel: Channel) async throws -> Message {
        let file = FileManager.default.temporaryDirectory.appending(path: name)
        try data.write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let uploaded = try await api.upload(file: file, filename: name, contentType: type)
        XCTAssertTrue(gateway.send(.sendMessage(channelId: channel.id, content: text, attachmentIds: [uploaded.id])))
        return try await message(containing: text, in: channel)
    }

    /// Waits until the server has the reaction, for the same reason.
    func react(_ emoji: String, to message: Message) async throws {
        XCTAssertTrue(gateway.send(.addReaction(messageId: message.id, emoji: emoji)))
        let deadline = Date().addingTimeInterval(10)
        while Date() < deadline {
            let page = try await api.messages(channelId: message.channelId)
            if page.reactions.contains(where: { $0.messageId == message.id && $0.emoji == emoji }) { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        throw NotFound(text: "\(emoji) on \(message.content)")
    }

    func message(containing text: String, in channel: Channel) async throws -> Message {
        try await message(containing: text, inChannel: channel.id)
    }

    /// In a channel or a thread, by its id.
    func message(containing text: String, inChannel channelId: String) async throws -> Message {
        let deadline = Date().addingTimeInterval(10)
        while Date() < deadline {
            if let found = try await api.messages(channelId: channelId).items.first(where: { $0.content == text }) {
                return found
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        throw NotFound(text: text)
    }

    struct NotFound: Error {
        let text: String
    }
}
