import FluxProtocol
import XCTest

/// You and server settings end to end, against the private dev stack: editing your profile and
/// status, a channel's notifications, and, as the server's owner, making and renaming a channel and
/// managing members. What the app shows is checked against what the server then holds.
@MainActor
final class YouTests: XCTestCase {
    let server = URL(string: ProcessInfo.processInfo.environment["FLUX_TEST_SERVER"] ?? "http://127.0.0.1:5250")!

    override func setUp() {
        continueAfterFailure = false
    }

    /// Edit profile: a new username, a nickname for the server; then the status.
    func testEditProfileAndStatus() async throws {
        let tag = String(UUID().uuidString.prefix(6)).lowercased()
        let me = try await APIClient(baseURL: server).signInLocally(username: "ana\(tag)")
        let api = APIClient(baseURL: server).signedIn(as: me.token)
        let app = launch(token: me.token)

        let edit = app.buttons["edit-profile"]
        try require(edit, "You shows Edit profile", timeout: 15)
        keep(app, "you 1 tab")
        edit.tap()

        // The username, saved, is the server's.
        let field = app.textFields["username-field"]
        try require(field, "Edit profile opens", timeout: 5)
        replace(field, with: "ana\(tag)x")
        app.buttons["username-save"].tap()
        try await waitUntil { try await api.currentUser()?.username == "ana\(tag)x" }
        keep(app, "you 2 edit profile")

        // A nickname for the server.
        app.buttons["nickname-row"].tap()
        let nickname = app.textFields["nickname-field"]
        try require(nickname, "the nickname sheet opens", timeout: 5)
        nickname.typeText("Ana B")
        app.buttons["nickname-save"].tap()
        let communityList = try await api.servers()
        let community = try XCTUnwrap(communityList.first)
        try await waitUntil {
            try await api.members(serverId: community.id).first { $0.userId == me.user.id }?.nickname == "Ana B"
        }
        try require(app.staticTexts["Ana B"], "the card shows the nickname", timeout: 5)

        // Status: do not disturb, on the server too.
        app.buttons["back"].firstMatch.tap()
        let status = app.buttons["status-row"]
        try await hittable(status, "back on You")
        status.tap()
        let dnd = app.buttons["status-dnd"]
        try require(dnd, "the status sheet opens", timeout: 5)
        keep(app, "you 3 status")
        dnd.tap()
        try await waitUntil { try await api.currentUser()?.status == "dnd" }
        try await waitUntil { status.label.contains("Do not disturb") }
    }

    /// Notifications: the server-wide level, and a channel muted for an hour.
    func testNotificationSettings() async throws {
        let tag = String(UUID().uuidString.prefix(6)).lowercased()
        let me = try await APIClient(baseURL: server).signInLocally(username: "ben\(tag)")
        let api = APIClient(baseURL: server).signedIn(as: me.token)
        let communityList = try await api.servers()
        let community = try XCTUnwrap(communityList.first)
        let generalList = try await api.channels(serverId: community.id)
        let general = try XCTUnwrap(generalList.first { $0.name == "general" })
        let app = launch(token: me.token)

        let row = app.buttons["settings-notifications"]
        try require(row, "You lists Notifications", timeout: 15)
        row.tap()
        let all = app.buttons["server-level-all"]
        try require(all, "Notifications opens", timeout: 5)
        all.tap()
        try await waitUntil { try await api.notificationSettings().settings.defaultChannelSetting == "all" }
        keep(app, "you 4 notifications")

        let channel = app.buttons["notify-channel-general"]
        reveal(channel, in: app)
        channel.tap()
        let hour = app.buttons["mute-60"]
        try require(hour, "the channel's sheet opens", timeout: 5)
        hour.tap()
        try await waitUntil {
            let until = try await api.notificationSettings().settings.mutedChannels[general.id] ?? 0
            return until > Date().timeIntervalSince1970 * 1000 + 50 * 60 * 1000
        }
        try require(app.buttons["unmute"], "the sheet says it is muted", timeout: 5)
        keep(app, "you 5 channel muted")
    }

    /// As the owner: a channel made from Server settings, then renamed in its settings.
    func testCreateAndRenameChannel() async throws {
        let tag = String(UUID().uuidString.prefix(6)).lowercased()
        let owner = try await ownerSignedIn()
        let communityList = try await owner.api.servers()
        let community = try XCTUnwrap(communityList.first)
        let app = launch(token: owner.token)

        try require(app.buttons["server-settings"], "You lists Server settings", timeout: 15)
        app.buttons["server-settings"].tap()
        try require(app.buttons["manage-channels"], "the owner manages channels", timeout: 5)
        keep(app, "you 6 server settings")
        app.buttons["manage-channels"].tap()
        let create = app.buttons["create-menu"]
        try require(create, "Channels opens", timeout: 5)
        create.tap()
        let item = app.buttons["Create channel"]
        try require(item, "the create menu opens", timeout: 5)
        item.tap()

        // Typed the server's way: lowercase, dashes for spaces.
        let name = app.textFields["new-channel-name"]
        try require(name, "Create channel opens", timeout: 5)
        name.typeText("Made \(tag)")
        XCTAssertEqual(name.value as? String, "made-\(tag)")
        app.buttons["create-confirm"].tap()
        var made: Channel?
        try await waitUntil {
            made = try await owner.api.channels(serverId: community.id).first { $0.name == "made-\(tag)" }
            return made != nil
        }

        let listed = app.buttons["admin-channel-made-\(tag)"]
        reveal(listed, in: app)
        try require(listed, "the new channel is listed", timeout: 5)
        keep(app, "you 7 channels")

        // Back to Home, and in the channel bar's menu its long press renames it.
        let bar = app.buttons["channel-menu"]
        for _ in 0..<5 where !(bar.exists && bar.isHittable) {
            app.buttons["back"].firstMatch.tap()
            try await Task.sleep(for: .milliseconds(700))
        }
        try await hittable(bar, "back on Home")
        bar.tap()
        let row = app.buttons["menu-channel-made-\(tag)"]
        try require(row, "the channel menu lists it", timeout: 5)
        reveal(row, in: app)
        row.press(forDuration: 1.2)
        let edit = app.buttons["Edit channel"]
        try require(edit, "its long press offers Edit channel", timeout: 5)
        XCTAssertTrue(app.buttons["Delete channel"].exists, "and Delete channel")
        keep(app, "you 7b channel menu")
        edit.tap()
        let field = app.textFields["channel-name-field"]
        try require(field, "its settings open", timeout: 5)
        replace(field, with: "renamed-\(tag)")
        app.buttons["channel-save"].tap()
        try await waitUntil {
            try await owner.api.channels(serverId: community.id).first { $0.id == made?.id }?.name == "renamed-\(tag)"
        }
        keep(app, "you 8 renamed")
    }

    /// As the owner: someone's nickname from their long press, and someone removed, asked first.
    func testSetNicknameAndRemoveMember() async throws {
        let tag = String(UUID().uuidString.prefix(6)).lowercased()
        let owner = try await ownerSignedIn()
        let communityList = try await owner.api.servers()
        let community = try XCTUnwrap(communityList.first)
        let kim = try await APIClient(baseURL: server).signInLocally(username: "kim\(tag)")
        let gone = try await APIClient(baseURL: server).signInLocally(username: "gone\(tag)")
        let app = launch(token: owner.token)

        try require(app.buttons["server-settings"], timeout: 15)
        app.buttons["server-settings"].tap()
        try require(app.buttons["manage-members"], timeout: 5)
        app.buttons["manage-members"].tap()
        let search = app.textFields["member-search"]
        try require(search, "Members opens", timeout: 5)
        search.tap()
        search.typeText("kim\(tag)")

        // The long press: her card, and what the owner may do.
        let kimRow = app.buttons["member-kim\(tag)"]
        try require(kimRow, "search finds her", timeout: 5)
        kimRow.press(forDuration: 1.2)
        let change = app.buttons["Change nickname"]
        try require(change, "the long press offers her nickname", timeout: 5)
        keep(app, "you 9 person menu")
        change.tap()
        let nickname = app.textFields["nickname-field"]
        try require(nickname, "the nickname sheet opens", timeout: 5)
        nickname.typeText("Kimmy")
        app.buttons["nickname-save"].tap()
        try await waitUntil {
            try await owner.api.members(serverId: community.id).first { $0.userId == kim.user.id }?.nickname == "Kimmy"
        }

        // Removing asks first.
        replace(search, with: "gone\(tag)")
        let goneRow = app.buttons["member-gone\(tag)"]
        try require(goneRow, "search finds him", timeout: 5)
        goneRow.tap()
        let remove = app.buttons["action-remove"]
        reveal(remove, in: app)
        try require(remove, "his card offers removal", timeout: 5)
        remove.tap()
        let confirm = app.alerts["Remove gone\(tag)"].buttons["Remove"]
        try require(confirm, "removing asks first", timeout: 5)
        keep(app, "you 10 remove")
        confirm.tap()
        try await waitUntil {
            try await !owner.api.members(serverId: community.id).contains { $0.userId == gone.user.id }
        }
    }

    // MARK: Helpers

    private func launch(token: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxNoPush", "YES",
                                "-FluxServerURL", server.absoluteString, "-FluxDevToken", token, "-FluxTab", "you"]
        app.launch()
        return app
    }

    /// The server's owner, signed in by name (a development server lets anyone).
    private func ownerSignedIn() async throws -> (api: APIClient, token: String) {
        let anyone = try await APIClient(baseURL: server).signInLocally(username: "watcher")
        let api = APIClient(baseURL: server).signedIn(as: anyone.token)
        let communityList = try await api.servers()
        let community = try XCTUnwrap(communityList.first)
        let ownerList = try await api.members(serverId: community.id)
        let owner = try XCTUnwrap(ownerList.first { $0.role == "owner" })
        let signedIn = try await APIClient(baseURL: server).signInLocally(username: owner.username)
        return (APIClient(baseURL: server).signedIn(as: signedIn.token), signedIn.token)
    }

    private func replace(_ field: XCUIElement, with text: String) {
        field.tap()
        let old = (field.value as? String) ?? ""
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: old.count + 2) + text)
    }

    /// Swipes until the element is clear of the screen's foot: a row only peeking over the home
    /// indicator counts as hittable, but a tap there is the system's, not the row's.
    private func reveal(_ element: XCUIElement, in app: XCUIApplication) {
        for _ in 0..<6 where !(element.exists && element.isHittable && element.frame.maxY < app.frame.maxY - 40) {
            app.swipeUp(velocity: .slow)
        }
    }

    private func require(_ element: XCUIElement, _ what: String = "", timeout: TimeInterval) throws {
        guard element.waitForExistence(timeout: timeout) else {
            XCTFail(what.isEmpty ? "\(element) never appeared" : what)
            throw Missing()
        }
    }

    private func hittable(_ element: XCUIElement, _ what: String, timeout: TimeInterval = 5) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if element.exists, element.isHittable {
                try await Task.sleep(for: .milliseconds(600))
                return
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTFail(what)
        throw Missing()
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
