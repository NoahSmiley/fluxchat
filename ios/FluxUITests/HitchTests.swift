import FluxProtocol
import XCTest

/// How smoothly Home (the chat) scrolls, the channel menu scrolls, and Home swaps its channel. The
/// simulator gives XCTest's hitch metrics (XCTOSSignpostMetric) only a duration, so the app counts
/// late frames itself in debug builds (App/HitchProbe.swift, `-FluxHitchProbe YES`) and these read
/// it around each gesture: late milliseconds per second of motion, and how many frames were late. A community big enough to
/// scroll is made first: 40 channels written in, and 300 messages in one of them. Run on demand,
/// not in the selftest:
///
///   TEST_RUNNER_FLUX_HITCH=1 xcodebuild ... -only-testing:FluxUITests/HitchTests test
@MainActor
final class HitchTests: XCTestCase {
    let server = URL(string: ProcessInfo.processInfo.environment["FLUX_TEST_SERVER"] ?? "http://127.0.0.1:5250")!

    override func setUp() async throws {
        guard ProcessInfo.processInfo.environment["FLUX_HITCH"] != nil else {
            throw XCTSkip("hitch measurements run with FLUX_HITCH=1")
        }
        continueAfterFailure = true
    }

    /// Home is the chat: the channel it shows, the one with 300 messages, flicked through.
    func testHomeScrolling() async throws {
        let app = try await launch(["-FluxOpen", "busy"])
        XCTAssertTrue(app.staticTexts["busy line 299"].waitForExistence(timeout: 20))
        let flick = flicks(app)
        try await measure("home-scroll", app) { flick.down(); flick.up() }
    }

    /// The channel bar's menu, open over Home, flicked through its 42 channels.
    func testChannelMenuScrolling() async throws {
        let app = try await launch(["-FluxOpen", "general", "-FluxMenu", "YES"])
        XCTAssertTrue(app.buttons["menu-channel-topic-0"].waitForExistence(timeout: 20))
        let flick = flicks(app)
        try await measure("menu-scroll", app) { flick.up(); flick.down() }
    }

    /// Home's channel swapped from the menu: the busy one, then general, and again.
    func testSwitchingChannel() async throws {
        let app = try await launch(["-FluxOpen", "general"])
        let bar = app.buttons["channel-menu"]
        XCTAssertTrue(bar.waitForExistence(timeout: 20))
        // Where to tap, found once: no element of the app is looked up while it moves (a lookup is
        // an accessibility snapshot on its main thread, which would count against it).
        let origin = Self.screen
        let menu = origin.withOffset(CGVector(dx: bar.frame.midX, dy: bar.frame.midY))
        bar.tap()
        let busyRow = app.buttons["menu-channel-busy"]
        let generalRow = app.buttons["menu-channel-general"]
        XCTAssertTrue(busyRow.waitForExistence(timeout: 5))
        let busy = origin.withOffset(CGVector(dx: busyRow.frame.midX, dy: busyRow.frame.midY))
        let general = origin.withOffset(CGVector(dx: generalRow.frame.midX, dy: generalRow.frame.midY))
        generalRow.tap()
        try await Task.sleep(for: .seconds(1))
        try await measure("switch-channel", app) {
            menu.tap()
            Thread.sleep(forTimeInterval: 0.6)
            busy.tap()
            Thread.sleep(forTimeInterval: 1.2)
            menu.tap()
            Thread.sleep(forTimeInterval: 0.6)
            general.tap()
            Thread.sleep(forTimeInterval: 1.2)
        }
    }

    /// The channel menu opened and closed, nothing picked.
    func testMenuOpening() async throws {
        let app = try await launch(["-FluxOpen", "general"])
        let bar = app.buttons["channel-menu"]
        XCTAssertTrue(bar.waitForExistence(timeout: 20))
        let menu = Self.screen.withOffset(CGVector(dx: bar.frame.midX, dy: bar.frame.midY))
        try await Task.sleep(for: .seconds(1))
        try await measure("menu-open", app) {
            menu.tap()
            Thread.sleep(forTimeInterval: 0.8)
            menu.tap()
            Thread.sleep(forTimeInterval: 0.8)
        }
    }

    // MARK: Measuring

    /// The screen's top left, through SpringBoard: a gesture at an app's coordinate first takes a
    /// snapshot of the app's whole accessibility tree on its main thread (in a profile, nine
    /// tenths of what the main thread did while a channel opened and closed), which then counts
    /// as the app's own late frames. SpringBoard's is taken instead, in its own process, and the
    /// touch goes to whatever is on screen.
    private static var screen: XCUICoordinate {
        XCUIApplication(bundleIdentifier: "com.apple.springboard").coordinate(withNormalizedOffset: .zero)
    }

    /// A fast flick up and down the middle of the screen, by coordinates found once.
    private func flicks(_ app: XCUIApplication) -> (up: () -> Void, down: () -> Void) {
        let size = app.frame.size
        let high = Self.screen.withOffset(CGVector(dx: size.width * 0.5, dy: size.height * 0.25))
        let low = Self.screen.withOffset(CGVector(dx: size.width * 0.5, dy: size.height * 0.8))
        return ({ low.press(forDuration: 0.01, thenDragTo: high, withVelocity: .fast, thenHoldForDuration: 0) },
                { high.press(forDuration: 0.01, thenDragTo: low, withVelocity: .fast, thenHoldForDuration: 0) })
    }

    private struct Reading {
        var late = 0.0, hitches = 0, frames = 0, span = 0.0

        init(_ label: String) {
            for part in label.split(separator: ";") {
                let pair = part.split(separator: "=")
                guard pair.count == 2 else { continue }
                switch pair[0] {
                case "late": late = Double(pair[1]) ?? 0
                case "hitches": hitches = Int(pair[1]) ?? 0
                case "frames": frames = Int(pair[1]) ?? 0
                case "span": span = Double(pair[1]) ?? 0
                default: break
                }
            }
        }
    }

    /// Five rounds of `gesture`, settled, as late ms per second and late frames; printed as
    /// `HITCH <name> ...` for the log, and attached to the test.
    private func measure(_ name: String, _ app: XCUIApplication, _ gesture: () -> Void) async throws {
        let probe = app.otherElements["hitch-probe"]
        XCTAssertTrue(probe.waitForExistence(timeout: 5), "the probe is on")
        try await Task.sleep(for: .seconds(2))
        let before = Reading(probe.label)
        for _ in 0..<5 { gesture() }
        try await Task.sleep(for: .seconds(1))
        let after = Reading(probe.label)
        let late = after.late - before.late
        let seconds = (after.span - before.span) / 1000
        let line = String(format: "HITCH %@ late=%.1fms over %.2fs = %.1f ms/s, %d late frames of %d", name, late, seconds,
                          seconds > 0 ? late / seconds : 0, after.hitches - before.hitches, after.frames - before.frames)
        print(line)
        let note = XCTAttachment(string: line)
        note.name = name
        note.lifetime = .keepAlways
        add(note)
    }

    /// The app signed in as someone in a community made big enough to scroll.
    private func launch(_ arguments: [String] = []) async throws -> XCUIApplication {
        let token = try await Self.community(server)
        let app = XCUIApplication()
        app.launchArguments += ["-FluxSilent", "YES", "-FluxSignedOut", "YES", "-FluxNoPush", "YES", "-FluxHitchProbe", "YES",
                                "-FluxServerURL", server.absoluteString, "-FluxDevToken", token] + arguments
        app.launch()
        return app
    }

    private static var made: String?

    /// 40 channels with a message each and "busy" with 300, once; the token of whoever reads them.
    private static func community(_ server: URL) async throws -> String {
        if let made { return made }
        let reader = try await APIClient(baseURL: server).signInLocally(username: "reader")
        let api = APIClient(baseURL: server, token: reader.token)
        let servers = try await api.servers()
        let community = try XCTUnwrap(servers.first)
        let members = try await api.members(serverId: community.id)
        let owner = try XCTUnwrap(members.first { $0.role == "owner" })
        let ownerToken = try await APIClient(baseURL: server).signInLocally(username: owner.username).token
        let admin = APIClient(baseURL: server, token: ownerToken)
        let channels = try await admin.channels(serverId: community.id)
        if !channels.contains(where: { $0.name == "busy" }) {
            // The busy one first, so it sits near the top of the channel menu with general.
            let busy = try await admin.createChannel(serverId: community.id, name: "busy", type: .text, parentId: nil)
            for n in 0..<300 {
                _ = try await admin.send(n % 7 == 0 ? "busy line \(n)\nwith a second line, and a third that runs on long enough to wrap twice on a phone"
                                         : "busy line \(n)", to: busy.id, nonce: UUID().uuidString)
            }
            for n in 0..<40 {
                let channel = try await admin.createChannel(serverId: community.id, name: "topic-\(n)", type: .text, parentId: nil)
                _ = try await admin.send("Something about topic \(n), with a few more words to wrap", to: channel.id, nonce: UUID().uuidString)
            }
        }
        made = reader.token
        return reader.token
    }
}
