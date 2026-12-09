import FluxProtocol
import XCTest

/// How smoothly the main surfaces scroll and push. The simulator gives XCTest's hitch metrics
/// (XCTOSSignpostMetric) only a duration, so the app counts late frames itself in debug builds
/// (App/HitchProbe.swift, `-FluxHitchProbe YES`) and these read it around each gesture: late
/// milliseconds per second of motion, and how many frames were late. A community big enough to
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

    func testHomeScrolling() async throws {
        let app = try await launch()
        XCTAssertTrue(app.buttons["channel-busy"].waitForExistence(timeout: 20))
        let flick = flicks(app)
        try await measure("home-scroll", app) { flick.up(); flick.down() }
    }

    func testChannelsTabScrolling() async throws {
        let app = try await launch(["-FluxTab", "channels"])
        XCTAssertTrue(app.buttons["list-channel-busy"].waitForExistence(timeout: 20))
        let flick = flicks(app)
        try await measure("channels-scroll", app) { flick.up(); flick.down() }
    }

    func testChatScrolling() async throws {
        let app = try await launch(["-FluxOpen", "busy"])
        XCTAssertTrue(app.staticTexts["busy line 299"].waitForExistence(timeout: 20))
        let flick = flicks(app)
        try await measure("chat-scroll", app) { flick.down(); flick.up() }
    }

    func testOpeningAChannel() async throws {
        let app = try await launch(["-FluxTab", "channels"])
        let row = app.buttons["list-channel-busy"]
        XCTAssertTrue(row.waitForExistence(timeout: 20))
        // Where to tap, found once: no element of the app is looked up while it moves (a lookup is
        // an accessibility snapshot on its main thread, which would count against it).
        let origin = Self.screen
        let open = origin.withOffset(CGVector(dx: row.frame.midX, dy: row.frame.midY))
        row.tap()
        let back = app.buttons["back"]
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        let close = origin.withOffset(CGVector(dx: back.frame.midX, dy: back.frame.midY))
        back.tap()
        try await Task.sleep(for: .seconds(1))
        try await measure("open-channel", app) {
            open.tap()
            Thread.sleep(forTimeInterval: 1.2)
            close.tap()
            Thread.sleep(forTimeInterval: 1.2)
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
            for n in 0..<40 {
                let channel = try await admin.createChannel(serverId: community.id, name: "topic-\(n)", type: .text, parentId: nil)
                _ = try await admin.send("Something about topic \(n), with a few more words to wrap", to: channel.id, nonce: UUID().uuidString)
            }
            let busy = try await admin.createChannel(serverId: community.id, name: "busy", type: .text, parentId: nil)
            for n in 0..<300 {
                _ = try await admin.send(n % 7 == 0 ? "busy line \(n)\nwith a second line, and a third that runs on long enough to wrap twice on a phone"
                                         : "busy line \(n)", to: busy.id, nonce: UUID().uuidString)
            }
        }
        made = reader.token
        return reader.token
    }
}
