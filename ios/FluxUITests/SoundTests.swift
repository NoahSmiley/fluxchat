import FluxProtocol
import XCTest

/// The desktop's sounds, heard by what the app writes down instead of playing them (-FluxSilent:
/// nothing ever sounds in a test): a mention in a channel Home isn't showing chimes, and
/// locking a room from the channel menu plays the lock.
@MainActor
final class SoundTests: XCTestCase {
    let server = URL(string: ProcessInfo.processInfo.environment["FLUX_TEST_SERVER"] ?? "http://127.0.0.1:5250")!

    override func setUp() {
        continueAfterFailure = false
    }

    func testAMentionChimesAndALockClicks() async throws {
        let tag = String(UUID().uuidString.prefix(6)).lowercased()
        let maya = try await Peer.signIn("maya", server: server)
        defer { maya.gateway.stop() }
        // The owner may lock anyone's room.
        let anyone = try await APIClient(baseURL: server).signInLocally(username: "watcher")
        let look = APIClient(baseURL: server, token: anyone.token)
        let communities = try await look.servers()
        let community = try XCTUnwrap(communities.first)
        let members = try await look.members(serverId: community.id)
        let owner = try XCTUnwrap(members.first { $0.role == "owner" })
        let me = try await APIClient(baseURL: server).signInLocally(username: owner.username)
        // A channel Home doesn't show: Home is general's chat.
        let made = try await maya.ownerMakesChannel("sounds-\(tag)", server: server)
        let side = try await maya.channel(named: made.name)

        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxNoPush", "YES",
                                "-FluxServerURL", server.absoluteString, "-FluxDevToken", me.token, "-FluxOpen", "general"]
        app.launch()
        let log = app.descendants(matching: .any)["sound-log"]
        let bar = app.buttons["channel-menu"]
        XCTAssertTrue(bar.waitForExistence(timeout: 20), "Home shows")
        try await until("Home shows general") { bar.label == "general" }

        // A mention of you in a channel Home isn't showing chimes.
        try await maya.say("@\(owner.username) sound check \(tag)", in: side)
        try await until("the mention chimes") { (log.label).split(separator: ",").contains("message") }

        // Maya's room, locked from its long press in the channel bar's menu.
        let room = try await maya.makeRoom("Den \(tag)")
        let call = try await maya.join(room)
        defer { call.cancel(with: .goingAway, reason: nil) }
        bar.tap()
        let row = app.buttons["menu-room-Den \(tag)"]
        XCTAssertTrue(row.waitForExistence(timeout: 10), "the room is listed while maya is in it")
        row.press(forDuration: 1.2)
        let lock = app.buttons["Lock room"]
        XCTAssertTrue(lock.waitForExistence(timeout: 5), "its long press offers Lock room")
        lock.tap()
        try await until("the lock plays") { log.label.split(separator: ",").contains("lock") }
        try await until("the server has it locked") {
            try await look.channels(serverId: community.id).first { $0.id == room.id }?.isLocked == true
        }
    }

    private func until(_ what: String, timeout: TimeInterval = 10, _ condition: () async throws -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while try await !condition() {
            guard Date() < deadline else {
                XCTFail("timed out: \(what)")
                return
            }
            try await Task.sleep(for: .milliseconds(200))
        }
    }
}
