import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

/// Two people through a real Flux server: set FLUX_TEST_SERVER to a development server whose auth
/// secret starts with `test-` (ios/scripts/devstack.sh starts one on http://127.0.0.1:5250).
let liveServer = ProcessInfo.processInfo.environment["FLUX_TEST_SERVER"].flatMap(URL.init(string:))

/// One at a time: two sign-ups at once can meet SQLite's write lock on the server ("database is
/// locked"), which real sign-ups, minutes apart, don't.
@MainActor
@Suite(.serialized, .enabled(if: liveServer != nil, "set FLUX_TEST_SERVER to run against a development server"))
struct LiveServerTests {
    struct Person {
        let api: APIClient
        let gateway: Gateway
        let store: ChatStore
    }

    func signIn(_ name: String, pingEvery: Duration = .seconds(20)) async throws -> Person {
        let anonymous = APIClient(baseURL: liveServer!)
        let signedIn = try await anonymous.signInLocally(username: name)
        let api = anonymous.signedIn(as: signedIn.token)
        let gateway = Gateway(url: api.gatewayURL, token: signedIn.token, pingInterval: pingEvery, pingTimeout: .seconds(2))
        let store = ChatStore(me: signedIn.user, service: api, gateway: gateway)
        gateway.onEvent = { store.handle($0) }
        gateway.onConnected = { store.gatewayConnected() }
        gateway.onStateChange = { if $0 != .connected { store.gatewayDisconnected() } }
        gateway.start()
        await store.load()
        return Person(api: api, gateway: gateway, store: store)
    }

    @Test func aMessageAndAReactionGoBetweenTwoPeople() async throws {
        let suffix = String(UUID().uuidString.prefix(6)).lowercased()
        let maya = try await signIn("maya\(suffix)")
        let tim = try await signIn("tim\(suffix)")
        defer {
            maya.gateway.stop()
            tim.gateway.stop()
        }
        #expect(await eventually(5) { maya.gateway.isConnected && tim.gateway.isConnected })
        let general = try #require(maya.store.channels.first { $0.name == "general" })
        await maya.store.open(general.id)
        await tim.store.open(general.id)

        let text = "Hello from the phone \(suffix)"
        #expect(maya.store.send(text, to: general.id))
        #expect(await eventually(5) { tim.store.histories[general.id]?.messages.contains { $0.content == text } == true })
        let sent = try #require(tim.store.histories[general.id]?.messages.first { $0.content == text })
        #expect(sent.senderId == maya.store.me.id)
        // The sender sees it too, from the server's own copy.
        #expect(await eventually(5) { maya.store.histories[general.id]?.messages.contains { $0.id == sent.id } == true })

        tim.store.toggleReaction("👍", on: sent)
        #expect(await eventually(5) { maya.store.reactions(of: sent).first?.userIds == [tim.store.me.id] })
        tim.store.toggleReaction("👍", on: sent)
        #expect(await eventually(5) { maya.store.reactions(of: sent).isEmpty })

        // History from REST agrees with what came live.
        let page = try await tim.api.messages(channelId: general.id)
        #expect(page.items.contains { $0.id == sent.id && $0.content == text })
    }

    /// What notifications use: a phone registers and asks for its badge; a Reply sends over REST,
    /// once however often it is tried; the extension reads one message with where it was; Mark as
    /// read moves the read point. The device token starts "dead", which the dev stack's fake Apple
    /// service answers as Apple answers for a removed app: the server forgets it.
    @Test func whatNotificationsAskOfTheServer() async throws {
        let suffix = String(UUID().uuidString.prefix(6)).lowercased()
        let maya = try await signIn("maya\(suffix)")
        let tim = try await signIn("tim\(suffix)")
        defer {
            maya.gateway.stop()
            tim.gateway.stop()
        }
        let general = try #require(maya.store.channels.first { $0.name == "general" })
        let device = "dead" + String(repeating: "0f", count: 30)
        try await tim.api.registerForPush(deviceToken: device, environment: "sandbox")
        #expect(try await tim.api.badge() == 0)

        let nonce = UUID().uuidString.lowercased()
        let first = try await maya.api.send("@tim\(suffix) are you in?", to: general.id, nonce: nonce)
        let again = try await maya.api.send("@tim\(suffix) are you in?", to: general.id, nonce: nonce)
        #expect(first.id == again.id)

        let view = try await tim.api.message(id: first.id)
        #expect(view.channel.name == "general")
        #expect(view.sender.username == "maya\(suffix)")
        #expect(view.message.content == "@tim\(suffix) are you in?")
        #expect(try await tim.api.badge() == 1)

        try await tim.api.ack(channelId: general.id, messageId: first.id)
        #expect(try await tim.api.badge() == 0)
        try await tim.api.unregisterForPush(deviceToken: device)
    }

    @Test func theServerAnswersWebSocketPings() async throws {
        let person = try await signIn("pinger\(String(UUID().uuidString.prefix(6)).lowercased())", pingEvery: .milliseconds(300))
        defer { person.gateway.stop() }
        var drops = 0
        person.gateway.onStateChange = { if $0 == .retrying { drops += 1 } }
        #expect(await eventually(5) { person.gateway.isConnected })
        // Several pings, each answered within the two seconds allowed.
        try await Task.sleep(for: .seconds(2))
        #expect(drops == 0)
        #expect(person.gateway.isConnected)
    }

    @Test func aBadTokenIsRefused() async throws {
        let gateway = Gateway(url: APIClient(baseURL: liveServer!).gatewayURL, token: "not-a-session",
                              backoff: Backoff(base: .seconds(10), max: .seconds(10), jitter: 0))
        var refused = false
        gateway.onRefused = { refused = true }
        gateway.start()
        #expect(await eventually(5) { refused })
        #expect(!gateway.isConnected)
        gateway.stop()
        #expect(try await APIClient(baseURL: liveServer!, token: "not-a-session").currentUser() == nil)
    }
}
