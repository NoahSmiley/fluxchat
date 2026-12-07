import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

/// Unread and mentions as the server keeps them, so reading on one device clears the others; what
/// was missed while the socket was down; and what the notification settings say.
@MainActor
@Suite struct ReadStateTests {
    func loaded(_ service: FakeService, _ gateway: FakeGateway) async -> ChatStore {
        let store = ChatStore(me: User(id: "me", username: "noah"), service: service, gateway: gateway)
        await store.load()
        return store
    }

    @Test func aMessageElsewhereIsUnreadAndMentionsAreCounted() async {
        let service = FakeService()
        service.states = [ReadState(channelId: "builds", unread: true, mentions: 2)]
        let store = await loaded(service, FakeGateway())
        #expect(store.readState("builds").mentions == 2)
        store.handle(.message(message("m1", at: 1, in: "general", "hi")))
        #expect(store.readState("general").unread)
        #expect(store.readState("general").mentions == 0)
        store.handle(.message(message("m2", at: 2, in: "general", "@noah look")))
        #expect(store.readState("general").mentions == 1)
        // Your own messages count for nothing.
        store.handle(.message(message("m3", at: 3, from: "me", in: "builds", "@noah note to self")))
        #expect(store.readState("builds").mentions == 2)
    }

    @Test func openingAChannelReadsItAndTellsTheServer() async {
        let service = FakeService()
        let gateway = FakeGateway()
        service.setPages("general", [MessagesPage(items: [message("m1", at: 1), message("m2", at: 2)], cursor: nil, hasMore: false)])
        let store = await loaded(service, gateway)
        store.handle(.message(message("m0", at: 0, in: "general", "earlier")))
        #expect(store.readState("general").unread)
        await store.open("general")
        #expect(!store.readState("general").unread)
        #expect(gateway.sent.contains(.ack(channelId: "general", messageId: "m2")))
        // A message that comes while it is open is read at once, and acknowledged once.
        store.handle(.message(message("m4", at: 4)))
        store.markRead("general")
        #expect(gateway.sent.filter { $0 == .ack(channelId: "general", messageId: "m4") }.count == 1)
        #expect(!store.readState("general").unread)
        // Read on another device: the server says so.
        store.handle(.message(message("b1", at: 5, in: "builds", "x")))
        store.handle(.readState(channelId: "builds", lastReadAt: nil, lastReadMessageId: "b1"))
        #expect(!store.readState("builds").unread)
    }

    @Test func reconnectingCatchesUpFromTheNewestMessage() async {
        let service = FakeService()
        let gateway = FakeGateway()
        service.setPages("general", [MessagesPage(items: [message("m1", at: 1), message("m2", at: 2)], cursor: nil, hasMore: false)])
        let store = await loaded(service, gateway)
        await store.open("general")
        service.after = [
            "m2": MessagesPage(items: [message("m3", at: 3), message("m4", at: 4)], cursor: nil, hasMore: true),
            "m4": MessagesPage(items: [message("m5", at: 5)], cursor: nil, hasMore: false),
        ]
        store.gatewayConnected()
        #expect(await eventually(2) { store.histories["general"]?.messages.last?.id == "m5" })
        #expect(store.histories["general"]?.messages.map(\.id) == ["m1", "m2", "m3", "m4", "m5"])
        #expect(service.askedAfter == ["m2", "m4"])
        #expect(gateway.sent.contains(.ack(channelId: "general", messageId: "m5")))
    }

    @Test func settingsSayWhatIsMutedAndWhatNotifies() {
        var settings = NotificationSettings.defaults
        settings.mutedChannels = ["a": -1, "b": 1000, "c": 4_102_444_800_000]
        settings.mutedCategories = ["cat": -1]
        settings.channelSettings = ["x": "default", "y": "all"]
        settings.categorySettings = ["cat": "none"]
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        #expect(settings.isMuted(channel: "a", category: nil, now: now))
        #expect(!settings.isMuted(channel: "b", category: nil, now: now))
        #expect(settings.isMuted(channel: "c", category: nil, now: now))
        #expect(settings.isMuted(channel: "d", category: "cat", now: now))
        #expect(settings.level(channel: "x", category: "cat") == "none")
        #expect(settings.level(channel: "y", category: "cat") == "all")
        #expect(settings.level(channel: "z", category: nil) == "only_mentions")
    }
}
