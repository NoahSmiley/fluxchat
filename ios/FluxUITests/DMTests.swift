import XCTest

/// Direct messages between the phone and desktop computers running the desktop's own DM code
/// (ios/scripts/dmtest.sh runs it, with its harness and a private server and Athion; without them
/// it is skipped). tim is the phone's account, with a desktop of his own (tim-desktop); maya is on
/// hers (maya-desktop). The phone unlocks with tim's password (a wrong one first), reads and sends,
/// shows what no key opens as unreadable, writes notes tim's desktop reads, sees maya's key change
/// and compares codes with her, is signed out by a password change on tim's desktop and moves to
/// the new password, and, its keys wiped, joins again as a new phone. The server's database never
/// holds any of the text.
@MainActor
final class DMTests: XCTestCase {
    private var harness: DMHarness!
    private var server = ""

    func testDirectMessagesWithTheDesktopAreEndToEndEncrypted() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let address = environment["FLUX_DM_HARNESS"], let url = URL(string: address) else {
            throw XCTSkip("needs the DM harness: ios/scripts/dmtest.sh")
        }
        server = environment["FLUX_TEST_SERVER"] ?? "http://127.0.0.1:5390"
        harness = DMHarness(url: url)
        let setup = try await harness.setup()
        let tim = setup.tim
        let maya = setup.maya

        // A phone signed in another way than the password (a token, as the browser sign-in gives):
        // the account has keys (tim's desktop set it up), this phone none yet.
        var app = launch(token: tim.token!, fresh: true)
        let row = app.buttons["dm-\(maya.username)"]
        try require(row, "the Messages tab lists the conversation with maya", timeout: 30)
        try require(app.secureTextFields["list-unlock-password"], "a locked phone says so on the list", timeout: 10)
        XCTAssertTrue(app.buttons["dm-notes"].exists, "notes to yourself, pinned")
        keep(app, "01 messages, locked")

        row.tap()
        let password = app.secureTextFields["unlock-password"]
        try require(password, "a locked conversation asks for the password in place of the composer", timeout: 10)
        XCTAssertFalse(app.textViews["composer"].exists || app.textFields["composer"].exists, "no composer while locked")
        keep(app, "02 conversation, locked")

        // A wrong password opens nothing.
        password.tap()
        password.typeText("not the password at all")
        app.buttons["unlock"].tap()
        try require(app.staticTexts["unlock-error"], "a wrong password is said so", timeout: 60)
        XCTAssertEqual(app.staticTexts["unlock-error"].label, "That password isn't right.")
        keep(app, "03 wrong password")

        // The right one unlocks: the phone joins the account from the vault, and reads.
        password.tap()
        password.clearAndType(tim.password!)
        app.buttons["unlock"].tap()
        try require(text(app, "hello from the desktop"), "maya's message opens once unlocked", timeout: 60)
        try require(composer(app), "the composer is back", timeout: 10)
        keep(app, "04 unlocked")

        // The phone sends; maya's desktop reads it.
        try await send(app, "hello from the phone")
        try await until("maya's desktop reads the phone's message") {
            try await self.harness.messages("maya-desktop", with: "tim").contains { $0.text == "hello from the phone" }
        }
        // And maya writes, live.
        _ = try await harness.send(from: "maya-desktop", to: "tim", text: "and back from the desktop")
        try require(text(app, "and back from the desktop"), "a message from the desktop arrives live", timeout: 15)

        // Messages no key should open as genuine show as unreadable, never as text.
        _ = try await harness.forge("wrong-key", in: setup.dmChannelId)
        try require(text(app, "[encrypted message - decryption failed]"), "one sealed with a key that isn't maya's isn't shown", timeout: 15)
        _ = try await harness.forge("tampered", in: setup.dmChannelId)
        _ = try await harness.forge("copy", in: setup.dmChannelId)
        app.buttons["back"].tap()
        try require(row, "back on the list", timeout: 10)
        row.tap()
        try require(text(app, "[a copy of another message, so it isn't shown]"), "a copy under another id isn't shown", timeout: 15)
        keep(app, "05 what no key opens")

        // The server's database holds the sealed form only.
        for typed in ["hello from the phone", "and back from the desktop", "hello from the desktop"] { try await harness.typed(typed) }
        let db = try await harness.db()
        XCTAssertFalse(db.plaintextFound, "no message's text in the server's database: \(db.found)")
        XCTAssertGreaterThan(db.rows.count, 3)
        XCTAssertTrue(db.rows.allSatisfy { $0.ciphertext.hasPrefix("v2:") || !$0.ciphertext.contains(" ") }, "every row is sealed")

        // Notes to yourself: written here, read on tim's desktop, and the other way.
        app.buttons["back"].tap()
        let notes = app.buttons["dm-notes"]
        try require(notes, "notes on the list", timeout: 10)
        notes.tap()
        try require(app.descendants(matching: .any)["dm-start"], "notes open at their beginning", timeout: 15)
        try await send(app, "a note from the phone")
        try await until("tim's desktop reads the phone's note") {
            try await self.harness.messages("tim-desktop", with: "self").contains { $0.text == "a note from the phone" }
        }
        _ = try await harness.send(from: "tim-desktop", to: "self", text: "a note from the desktop")
        app.buttons["back"].tap()
        notes.tap()
        try require(text(app, "a note from the desktop"), "the desktop's note reads here", timeout: 15)
        XCTAssertFalse(app.buttons["dm-verify"].exists, "no code to compare with yourself")
        keep(app, "06 notes to yourself")
        app.buttons["back"].tap()

        // maya changes her password on her desktop: a new account key. The phone holds what it
        // sends to her until tim accepts it, and the codes match on both sides.
        try await harness.changePassword("maya-desktop", to: "a brand new desktop passphrase")
        row.tap()
        try require(app.buttons["compare-codes"], "maya's key change waits for tim, in place of the composer", timeout: 30)
        keep(app, "07 her key changed")
        app.buttons["compare-codes"].tap()
        let code = app.descendants(matching: .any)["safety-code"]
        try require(code, "the safety code shows", timeout: 10)
        let theirs = try await harness.safetyCode("maya-desktop", with: "tim")
        XCTAssertEqual(code.value as? String, theirs.code, "the phone's code is maya's desktop's")
        keep(app, "08 safety code")
        app.buttons["codes-match"].tap()
        try require(app.staticTexts["Share earlier messages?"], "after a key change, sharing earlier messages is offered", timeout: 10)
        app.buttons["Not now"].tap()
        try require(composer(app), "the composer is back once her key is accepted", timeout: 10)
        try await send(app, "after her key change")
        try await until("maya reads what the phone sealed to her new key") {
            try await self.harness.messages("maya-desktop", with: "tim").contains { $0.text == "after her key change" }
        }

        // tim changes his password on his desktop: the phone's session ends there, its keys stay.
        let newPassword = "an entirely different passphrase"
        try await harness.changePassword("tim-desktop", to: newPassword)
        app.buttons["back"].tap()
        try require(app.buttons["Sign in with Athion"], "the phone is signed out by the change", timeout: 60)
        keep(app, "09 signed out by a password change")
        app.terminate()

        // Signed in again, the phone still has its keys, and asks for the new password.
        app = launch(token: try await harness.token("tim"), fresh: false)
        let reset = app.secureTextFields["dialog-password"]
        try require(reset, "the phone asks for the new password", timeout: 60)
        keep(app, "10 your password changed")
        reset.typeText(newPassword)
        app.buttons["dialog-continue"].tap()
        XCTAssertTrue(reset.waitForNonExistence(timeout: 60), "the new password is taken")
        try require(row, "the list", timeout: 15)
        row.tap()
        try require(text(app, "after her key change"), "everything sent before still reads", timeout: 30)
        try await send(app, "after my own password change")
        // tim's account key changed with the rotation: maya's desktop waits for her to accept it,
        // and until then reads nothing sealed with it. Her code is the phone's.
        let mayas = try await harness.safetyCode("maya-desktop", with: "tim")
        app.buttons["dm-verify"].tap()
        let phoneCode = app.descendants(matching: .any)["safety-code"]
        try require(phoneCode, "the phone's safety code", timeout: 10)
        XCTAssertEqual(phoneCode.value as? String, mayas.code, "after tim's rotation, the phone's code is maya's desktop's")
        app.buttons["codes-close"].tap()
        try await harness.accept("maya-desktop", of: "tim")
        try await until("maya reads it, once she accepted tim's new key") {
            try await self.harness.messages("maya-desktop", with: "tim").contains { $0.text == "after my own password change" }
        }
        app.terminate()

        // A new phone (its keys gone): it joins with the password and reads the whole history.
        app = launch(token: try await harness.token("tim"), fresh: true)
        try require(row, "the list on a new phone", timeout: 30)
        row.tap()
        let unlock = app.secureTextFields["unlock-password"]
        try require(unlock, "a new phone is locked", timeout: 15)
        unlock.tap()
        unlock.typeText(newPassword)
        app.buttons["unlock"].tap()
        try require(text(app, "hello from the desktop"), "the first message reads on the new phone", timeout: 60)
        XCTAssertTrue(text(app, "after my own password change").waitForExistence(timeout: 10), "and the last")
        keep(app, "11 a new phone")
        for typed in ["a note from the phone", "a note from the desktop", "after her key change", "after my own password change"] {
            try await harness.typed(typed)
        }
        let after = try await harness.db()
        XCTAssertFalse(after.plaintextFound, "still no text in the server's database: \(after.found ?? [])")
        app.terminate()

        // Another new phone, signed in with the password on the sign-in page, as the desktop signs
        // in (src/pages/LoginPage.tsx): the DM keys finish with the same keys, so the password
        // isn't asked for again, and the history reads.
        app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxServerURL", server, "-FluxSignedOut", "YES", "-FluxTab", "messages"]
        app.launch()
        let login = app.textFields["signin-login"]
        try require(login, "the sign-in page takes the Athion password", timeout: 20)
        login.tap()
        login.typeText("tim")
        let signInPassword = app.secureTextFields["signin-password"]
        signInPassword.tap()
        signInPassword.typeText(newPassword)
        keep(app, "12 sign in with the password")
        app.buttons["signin-submit"].tap()
        try require(row, "signed in, the list", timeout: 60)
        let opened = NSPredicate(format: "label CONTAINS %@", "after my own password change")
        await fulfillment(of: [expectation(for: opened, evaluatedWith: row)], timeout: 60)
        XCTAssertFalse(app.secureTextFields["list-unlock-password"].exists, "never asked for the password again")
        row.tap()
        try require(text(app, "hello from the desktop"), "the first message reads", timeout: 30)
        XCTAssertFalse(app.secureTextFields["unlock-password"].exists, "and the conversation isn't locked")
        app.terminate()

        // The list as a shell without tabs shows it. In a sheet: its own close button, and a
        // conversation opened from it closes the sheet and pushes over what was under it.
        app = launch(token: try await harness.token("tim"), fresh: false, extra: ["-FluxMessagesAs", "sheet"])
        let close = app.buttons["messages-close"]
        try require(close, "in a sheet, the list closes with its own button", timeout: 30)
        try require(row, "and lists the conversation", timeout: 15)
        keep(app, "13 messages in a sheet")
        try tapVisible(app, app.buttons.matching(identifier: "dm-\(maya.username)"), "maya's row in the sheet")
        try require(composer(app), "the conversation opens from the sheet", timeout: 15)
        XCTAssertTrue(close.waitForNonExistence(timeout: 5), "the sheet closed for it")
        try tapVisible(app, app.buttons.matching(identifier: "back"), "the conversation's back")
        try require(app.buttons["new-message"], "back, the list that was under the sheet", timeout: 10)
        XCTAssertTrue(app.buttons["back"].waitForNonExistence(timeout: 5), "a root list has no back")
        app.terminate()

        // Pushed: its own back; a conversation pushes over it, and back comes to it.
        app = launch(token: try await harness.token("tim"), fresh: false, extra: ["-FluxMessagesAs", "pushed"])
        try require(app.buttons["back"], "pushed, the list goes back", timeout: 30)
        try require(row, "and lists the conversation", timeout: 15)
        try await Task.sleep(for: .seconds(1))
        keep(app, "14 messages pushed")
        try tapVisible(app, app.buttons.matching(identifier: "dm-\(maya.username)"), "maya's row in the pushed list")
        try require(composer(app), "the conversation pushes over the pushed list", timeout: 15)
        try tapVisible(app, app.buttons.matching(identifier: "back"), "the conversation's back")
        try require(app.buttons["new-message"], "back from it, the pushed list", timeout: 10)
        try tapVisible(app, app.buttons.matching(identifier: "back"), "the pushed list's back")
        XCTAssertTrue(app.buttons["back"].waitForNonExistence(timeout: 5), "back again, the root list")
        XCTAssertTrue(app.buttons["new-message"].exists, "which is the list under it")
    }

    // MARK: Steps

    private func launch(token: String, fresh: Bool, extra: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxServerURL", server, "-FluxDevToken", token, "-FluxTab", "messages"]
        if fresh { app.launchArguments += ["-FluxSignedOut", "YES"] }
        app.launchArguments += extra
        app.launch()
        return app
    }

    private func composer(_ app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any)["composer"]
    }

    private func text(_ app: XCUIApplication, _ words: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
    }

    private func send(_ app: XCUIApplication, _ words: String) async throws {
        let field = composer(app)
        try require(field, "the composer", timeout: 10)
        field.tap()
        field.typeText(words)
        app.buttons["send"].tap()
        try require(text(app, words), "\(words) shows as sent", timeout: 15)
        try await harness.typed(words)
    }

    private func until(_ what: String, timeout: TimeInterval = 30, _ condition: () async throws -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if (try? await condition()) == true { return }
            try await Task.sleep(for: .milliseconds(400))
        }
        XCTFail("timed out: \(what)")
        throw Missing()
    }

    private func require(_ element: XCUIElement, _ what: String, timeout: TimeInterval) throws {
        guard element.waitForExistence(timeout: timeout) else {
            XCTFail(what)
            throw Missing()
        }
    }

    private struct Missing: Error {}

    /// The one of these on screen: a list under a sheet, or under a push, keeps its own (a list
    /// pushed over stays in the tree, its frame empty).
    private func tapVisible(_ app: XCUIApplication, _ query: XCUIElementQuery, _ what: String, timeout: TimeInterval = 10) throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            let screen = app.frame
            for index in 0..<query.count {
                let element = query.element(boundBy: index)
                let frame = element.frame
                guard !frame.isEmpty, screen.contains(CGPoint(x: frame.midX, y: frame.midY)) else { continue }
                // At its place on screen: the element itself would resolve again when tapped.
                app.coordinate(withNormalizedOffset: .zero)
                    .withOffset(CGVector(dx: frame.midX - screen.minX, dy: frame.midY - screen.minY)).tap()
                return
            }
            Thread.sleep(forTimeInterval: 0.25)
        }
        XCTFail("not on screen: \(what)")
        throw Missing()
    }

    private func keep(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}

extension XCUIElement {
    /// Replaces what a field holds with `text`.
    func clearAndType(_ text: String) {
        if let value = value as? String, !value.isEmpty {
            typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: max(value.count, 40)))
        }
        typeText(text)
    }
}

/// The harness's side of the test (ios/scripts/dm-interop/harness.mjs).
struct DMHarness {
    let url: URL

    struct Person: Decodable {
        let userId: String
        let username: String
        var email: String?
        var password: String?
        var token: String?
    }

    struct Setup: Decodable {
        let tim: Person
        let maya: Person
        let dmChannelId: String
    }

    struct Read: Decodable {
        let id: String
        let senderId: String
        let text: String
    }

    struct Row: Decodable {
        let id: String
        let ciphertext: String
    }

    struct Database: Decodable {
        let rows: [Row]
        let plaintextFound: Bool
        let found: [String]?
    }

    struct Code: Decodable {
        let code: String
        let keyId: String
    }

    private func call<T: Decodable>(_ method: String, _ path: String, query: [URLQueryItem] = [], body: [String: Any]? = nil) async throws -> T {
        var parts = URLComponents(url: url.appending(path: path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty { parts.queryItems = query }
        var request = URLRequest(url: parts.url!, timeoutInterval: 120)
        request.httpMethod = method
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw NSError(domain: "DMHarness", code: (response as? HTTPURLResponse)?.statusCode ?? 0,
                          userInfo: [NSLocalizedDescriptionKey: "\(path): \(String(decoding: data, as: UTF8.self))"])
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    private struct Empty: Decodable {}
    private struct Token: Decodable { let token: String }
    private struct Sent: Decodable { let id: String }

    func setup() async throws -> Setup {
        let setup: Setup = try await call("POST", "setup", body: [:])
        guard setup.tim.token != nil, setup.tim.password != nil else { throw NSError(domain: "DMHarness", code: 1) }
        return setup
    }

    func token(_ peer: String) async throws -> String {
        let answer: Token = try await call("POST", "token", body: ["peer": peer])
        return answer.token
    }

    func send(from: String, to: String, text: String) async throws -> String {
        let sent: Sent = try await call("POST", "send", body: ["from": from, "to": to, "text": text])
        return sent.id
    }

    func messages(_ peer: String, with other: String) async throws -> [Read] {
        try await call("GET", "messages", query: [URLQueryItem(name: "peer", value: peer), URLQueryItem(name: "with", value: other)])
    }

    func changePassword(_ peer: String, to password: String) async throws {
        let _: Empty = try await call("POST", "change-password", body: ["peer": peer, "newPassword": password])
    }

    func safetyCode(_ peer: String, with other: String) async throws -> Code {
        try await call("GET", "safety-code", query: [URLQueryItem(name: "peer", value: peer), URLQueryItem(name: "with", value: other)])
    }

    private struct Accepted: Decodable { let accepted: Bool }

    func accept(_ peer: String, of other: String) async throws {
        let answer: Accepted = try await call("POST", "accept", body: ["peer": peer, "of": other])
        guard answer.accepted else { throw NSError(domain: "DMHarness", code: 2, userInfo: [NSLocalizedDescriptionKey: "\(peer) didn't accept \(other)'s key"]) }
    }

    func forge(_ kind: String, in dmChannelId: String) async throws -> String {
        let made: Sent = try await call("POST", "forge", body: ["kind": kind, "dmChannelId": dmChannelId])
        return made.id
    }

    func typed(_ text: String) async throws {
        let _: Empty = try await call("POST", "texts", body: ["text": text])
    }

    func db() async throws -> Database {
        try await call("GET", "db")
    }
}

