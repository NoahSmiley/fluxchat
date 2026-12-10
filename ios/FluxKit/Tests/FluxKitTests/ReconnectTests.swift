import Testing
@testable import FluxChat
@testable import FluxProtocol

@MainActor
@Suite struct ReconnectTests {
    @Test func aNewSocketForgetsWhoWasInCallsOnlineAndTyping() async {
        let store = ChatStore(me: User(id: "me", username: "noah"), service: FakeService(channels: OpeningARoomTests.rooms), gateway: FakeGateway())
        await store.load()
        store.handle(.voiceState(channelId: "r1", participants: [VoiceParticipant(userId: "kai", username: "kai")]))
        store.handle(.presence(userId: "kai", status: "online"))
        store.handle(.typing(channelId: "general", userId: "kai", active: true))
        // Away: kai left the room, went offline and stopped typing, and nothing said so.
        store.gatewayDisconnected()
        store.gatewayConnected()
        #expect(store.voiceStates.isEmpty)
        #expect(store.presence.isEmpty)
        #expect(store.typing.isEmpty)
        #expect(store.visibleRooms(connectedRoom: nil).isEmpty)
        // The new socket's word puts back what still is.
        store.handle(.presence(userId: "kai", status: "idle"))
        #expect(store.presence["kai"] == "idle")
    }
}
