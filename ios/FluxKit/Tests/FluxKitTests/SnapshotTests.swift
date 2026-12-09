import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

/// The app opens on what was there last time: a snapshot survives the disk and shows until the
/// server answers, and never over what the server has already said.
@MainActor
@Suite struct SnapshotTests {
    @Test func aSnapshotOpensWhereTheAppLeftOff() async throws {
        let service = FakeService()
        service.setPages("general", [MessagesPage(items: (1...120).map { message("m\($0)", at: $0) }, cursor: nil, hasMore: true)])
        service.states = [ReadState(channelId: "builds", unread: true, mentions: 1)]
        let store = ChatStore(me: User(id: "me", username: "noah"), service: service, gateway: FakeGateway())
        await store.load()
        await store.open("general")
        let saved = try #require(store.snapshot())
        #expect(saved.messages["general"]?.count == ChatSnapshot.messagesKept)
        #expect(saved.messages["general"]?.last?.id == "m120")

        let data = try JSONEncoder().encode(saved)
        let read = try JSONDecoder().decode(ChatSnapshot.self, from: data)
        #expect(read == saved)

        let fresh = ChatStore(me: User(id: "me", username: "noah"), service: FakeService(), gateway: FakeGateway())
        fresh.restore(read)
        #expect(fresh.state == .loaded)
        #expect(fresh.channels.map(\.id) == store.channels.map(\.id))
        #expect(fresh.histories["general"]?.messages.last?.id == "m120")
        #expect(fresh.readState("builds").mentions == 1)
        #expect(fresh.name(of: "maya") == "maya")

        // Over what the server has said, it does nothing.
        let loaded = ChatStore(me: User(id: "me", username: "noah"), service: FakeService(), gateway: FakeGateway())
        await loaded.load()
        var other = read
        other.channels = []
        loaded.restore(other)
        #expect(!loaded.channels.isEmpty)
    }
}
