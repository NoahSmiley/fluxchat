import Foundation
import Testing
@testable import FluxProtocol

@MainActor
@Suite struct GatewayTests {
    let url = URL(string: "ws://127.0.0.1:5250/gateway")!
    let fast = Backoff(base: .milliseconds(20), max: .milliseconds(80), jitter: 0)
    let hello = #"{"type":"presence","userId":"me","status":"online"}"#

    @Test func connectedOnlyOnceTheServerSpeaks() async {
        let transport = FakeTransport()
        let gateway = Gateway(url: url, token: "secret", transport: transport, backoff: fast)
        var connects = 0
        var events: [ServerEvent] = []
        gateway.onConnected = { connects += 1 }
        gateway.onEvent = { events.append($0) }
        gateway.start()
        #expect(gateway.state == .connecting)
        #expect(transport.tokens == ["secret"])
        #expect(!gateway.send(.ping))

        transport.connections[0].deliver(hello)
        #expect(await eventually { gateway.state == .connected })
        #expect(connects == 1)
        #expect(events == [.presence(userId: "me", status: "online")])
        gateway.stop()
    }

    /// Every error frame is also heard with its nonce (the DM send it refuses), after its event.
    @Test func anErrorIsHeardWithItsNonce() async throws {
        let transport = FakeTransport()
        let gateway = Gateway(url: url, token: "t", transport: transport, backoff: fast)
        var heard: [String] = []
        var errors: [(String, String?)] = []
        gateway.onEvent = { if case .error(let message) = $0 { heard.append(message) } }
        gateway.onError = { message, nonce in
            // The event came first.
            #expect(heard.last == message)
            errors.append((message, nonce))
        }
        gateway.start()
        transport.connections[0].deliver(hello)
        #expect(await eventually { gateway.isConnected })
        transport.connections[0].deliver(try fixtureText("contract/gateway-error-nonce.json"))
        transport.connections[0].deliver(#"{"type":"dm_key_share","dmChannelId":"d"}"#)
        transport.connections[0].deliver(try fixtureText("contract/gateway-error.json"))
        #expect(await eventually { errors.count == 2 })
        #expect(errors.map(\.0) == ["Message too long", "Message too long"])
        #expect(errors.map(\.1) == ["send-2", nil])
        #expect(heard.count == 2)
        gateway.stop()
    }

    @Test func eventsGoOutInOrder() async {
        let transport = FakeTransport()
        let gateway = Gateway(url: url, token: "t", transport: transport, backoff: fast)
        gateway.start()
        transport.connections[0].deliver(hello)
        #expect(await eventually { gateway.isConnected })
        #expect(gateway.send(.joinChannel(channelId: "a")))
        #expect(gateway.send(.sendMessage(channelId: "a", content: "1")))
        #expect(gateway.send(.sendMessage(channelId: "a", content: "2")))
        #expect(await eventually { transport.connections[0].sent.count == 3 })
        #expect(transport.connections[0].sent == [
            #"{"channelId":"a","type":"join_channel"}"#,
            #"{"channelId":"a","content":"1","type":"send_message"}"#,
            #"{"channelId":"a","content":"2","type":"send_message"}"#,
        ])
        gateway.stop()
    }

    @Test func aDroppedSocketIsReplacedAndSubscriptionsCanBeMadeAgain() async {
        let transport = FakeTransport()
        let gateway = Gateway(url: url, token: "t", transport: transport, backoff: fast)
        var connects = 0
        var states: [Gateway.State] = []
        gateway.onConnected = { connects += 1 }
        gateway.onStateChange = { states.append($0) }
        gateway.start()
        transport.connections[0].deliver(hello)
        #expect(await eventually { gateway.isConnected })

        transport.connections[0].drop()
        #expect(await eventually { transport.connections.count == 2 })
        #expect(transport.connections[0].closed)
        transport.connections[1].deliver(hello)
        #expect(await eventually { connects == 2 })
        #expect(states == [.connecting, .connected, .retrying, .connecting, .connected])
        gateway.stop()
    }

    @Test func aSocketThatStopsAnsweringPingsIsReplaced() async {
        let transport = FakeTransport(answersPings: false)
        let gateway = Gateway(url: url, token: "t", transport: transport, backoff: fast,
                              pingInterval: .milliseconds(30), pingTimeout: .milliseconds(30))
        gateway.start()
        transport.connections[0].deliver(hello)
        #expect(await eventually { gateway.isConnected })
        #expect(await eventually { transport.connections.count == 2 })
        #expect(transport.connections[0].closed)
        gateway.stop()
    }

    @Test func aSocketThatAnswersPingsIsKept() async {
        let transport = FakeTransport(answersPings: true)
        let gateway = Gateway(url: url, token: "t", transport: transport, backoff: fast,
                              pingInterval: .milliseconds(20), pingTimeout: .milliseconds(50))
        gateway.start()
        transport.connections[0].deliver(hello)
        #expect(await eventually { gateway.isConnected })
        try? await Task.sleep(for: .milliseconds(200))
        #expect(transport.connections.count == 1)
        #expect(gateway.isConnected)
        gateway.stop()
    }

    @Test func aSocketClosedBeforeTheServerSpokeIsReportedAsRefused() async {
        let transport = FakeTransport()
        let gateway = Gateway(url: url, token: "expired", transport: transport, backoff: fast)
        var refusals = 0
        gateway.onRefused = { refusals += 1 }
        gateway.start()
        transport.connections[0].drop()
        #expect(await eventually { refusals == 1 })
        // A socket that dies after the server spoke is an ordinary drop.
        #expect(await eventually { transport.connections.count == 2 })
        transport.connections[1].deliver(hello)
        #expect(await eventually { gateway.isConnected })
        transport.connections[1].drop()
        #expect(await eventually { transport.connections.count == 3 })
        #expect(refusals == 1)
        gateway.stop()
    }

    @Test func stoppingEndsReconnecting() async {
        let transport = FakeTransport()
        let gateway = Gateway(url: url, token: "t", transport: transport, backoff: fast)
        gateway.start()
        transport.connections[0].drop()
        #expect(await eventually { gateway.state == .retrying })
        gateway.stop()
        try? await Task.sleep(for: .milliseconds(150))
        #expect(transport.connections.count == 1)
        #expect(gateway.state == .stopped)
    }

    @Test func reconnectingNowSkipsTheWait() async {
        let transport = FakeTransport()
        let slow = Backoff(base: .seconds(30), max: .seconds(30), jitter: 0)
        let gateway = Gateway(url: url, token: "t", transport: transport, backoff: slow)
        gateway.start()
        transport.connections[0].deliver(hello)
        #expect(await eventually { gateway.isConnected })
        transport.connections[0].drop()
        #expect(await eventually { gateway.state == .retrying })
        gateway.reconnectNow()
        #expect(transport.connections.count == 2)
        #expect(gateway.state == .connecting)
        gateway.stop()
    }

    @Test func backoffDoublesUpToItsCeiling() {
        let backoff = Backoff(base: .milliseconds(500), max: .seconds(30), jitter: 0)
        #expect((0...7).map { backoff.delay(attempt: $0) } == [.milliseconds(500), .seconds(1), .seconds(2), .seconds(4), .seconds(8), .seconds(16), .seconds(30), .seconds(30)])
        let spread = Backoff(base: .seconds(1), max: .seconds(30), jitter: 0.2)
        for _ in 0..<50 {
            let delay = spread.delay(attempt: 0).seconds
            #expect(delay >= 0.8 && delay <= 1.2)
        }
    }
}
