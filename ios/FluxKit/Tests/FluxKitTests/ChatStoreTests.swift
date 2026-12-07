import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

@MainActor
@Suite struct ChatStoreTests {
    let me = User(id: "me", username: "noah")

    func store(_ service: FakeService = FakeService(), gateway: FakeGateway = FakeGateway()) async -> ChatStore {
        let store = ChatStore(me: me, service: service, gateway: gateway)
        await store.load()
        return store
    }

    @Test func subscribesToEveryTextChannelAgainOnEachSocket() async {
        let gateway = FakeGateway()
        let store = await store(gateway: gateway)
        #expect(gateway.sent == [.joinChannel(channelId: "general"), .joinChannel(channelId: "builds")])
        #expect(store.channelRows.map(\.channel.name) == ["general", "projects", "builds"])
        #expect(store.favoriteEmoji == ["🎉"])
        // A new socket has no subscriptions: the store makes them again.
        store.gatewayConnected()
        #expect(gateway.sent.filter { $0 == .joinChannel(channelId: "general") }.count == 2)
    }

    @Test func messagesArrivingWhileTheFirstPageLoadsAreKeptOnce() async {
        let service = FakeService()
        service.setPages("general", [MessagesPage(items: [message("a", at: 1), message("b", at: 2)], cursor: nil, hasMore: false)])
        service.hold()
        let gateway = FakeGateway()
        let store = await store(service, gateway: gateway)
        let opening = Task { await store.open("general") }
        #expect(await eventually { service.requests.count == 1 })
        // Subscribed before the page was asked for.
        #expect(gateway.sent.contains(.joinChannel(channelId: "general")))
        store.handle(.message(message("b", at: 2)))
        store.handle(.message(message("c", at: 3)))
        service.release()
        await opening.value
        #expect(store.histories["general"]?.messages.map(\.id) == ["a", "b", "c"])
        #expect(store.histories["general"]?.firstPage == .loaded)
    }

    @Test func aNewerPageDropsWhatWasDeletedAndKeepsWhatCameAfter() async {
        let service = FakeService()
        service.setPages("general", [
            MessagesPage(items: [message("a", at: 1), message("b", at: 2), message("c", at: 3)], cursor: nil, hasMore: true),
            MessagesPage(items: [message("b", at: 2), message("d", at: 4)], cursor: nil, hasMore: true),
        ])
        let store = await store(service)
        await store.open("general")
        store.handle(.message(message("e", at: 5)))
        await store.loadNewest("general")
        // c was deleted while the socket was down; e arrived after the page was cut.
        #expect(store.histories["general"]?.messages.map(\.id) == ["a", "b", "d", "e"])
        #expect(store.histories["general"]?.hasMore == true)
    }

    @Test func aGapStartsTheHistoryOverFromTheNewestPage() async {
        let service = FakeService()
        service.setPages("general", [
            MessagesPage(items: [message("a", at: 1), message("b", at: 2)], cursor: nil, hasMore: false),
            MessagesPage(items: [message("x", at: 90), message("y", at: 91)], cursor: nil, hasMore: true),
        ])
        let store = await store(service)
        await store.open("general")
        await store.loadNewest("general")
        #expect(store.histories["general"]?.messages.map(\.id) == ["x", "y"])
        #expect(store.histories["general"]?.hasMore == true)
    }

    @Test func olderPagesGoInFrontFromTheOldestLoadedMessage() async {
        let service = FakeService()
        let newest = [message("c", at: 3), message("d", at: 4)]
        service.setPages("general", [
            MessagesPage(items: newest, cursor: newest[0].createdAt, hasMore: true),
            MessagesPage(items: [message("a", at: 1), message("b", at: 2)], cursor: nil, hasMore: false,
                         reactions: [Reaction(messageId: "a", userId: "maya", emoji: "👍")]),
        ])
        let store = await store(service)
        await store.open("general")
        await store.loadOlder("general")
        #expect(service.requests.last?.cursor == newest[0].createdAt)
        #expect(store.histories["general"]?.messages.map(\.id) == ["a", "b", "c", "d"])
        #expect(store.histories["general"]?.hasMore == false)
        #expect(store.histories["general"]?.reactions["a"]?.first?.userIds == ["maya"])
    }

    @Test func aReactionShowsAtOnceAndItsEchoChangesNothing() async {
        let service = FakeService()
        service.setPages("general", [MessagesPage(items: [message("a", at: 1)], cursor: nil, hasMore: false)])
        let gateway = FakeGateway()
        let store = await store(service, gateway: gateway)
        await store.open("general")
        let target = message("a", at: 1)

        store.toggleReaction("👍", on: target)
        #expect(gateway.sent.last == .addReaction(messageId: "a", emoji: "👍"))
        #expect(store.reactions(of: target).map(\.count) == [1])
        store.handle(.reactionAdd(Reaction(messageId: "a", userId: "me", emoji: "👍")))
        #expect(store.reactions(of: target).map(\.count) == [1])
        store.handle(.reactionAdd(Reaction(messageId: "a", userId: "maya", emoji: "👍")))
        #expect(store.reactions(of: target).first?.userIds == ["me", "maya"])

        store.toggleReaction("👍", on: target)
        #expect(gateway.sent.last == .removeReaction(messageId: "a", emoji: "👍"))
        #expect(store.reactions(of: target).first?.userIds == ["maya"])
        store.handle(.reactionRemove(Reaction(messageId: "a", userId: "maya", emoji: "👍")))
        #expect(store.reactions(of: target).isEmpty)
    }

    @Test func nothingIsSentWhileTheSocketIsDown() async {
        let service = FakeService()
        service.setPages("general", [MessagesPage(items: [message("a", at: 1)], cursor: nil, hasMore: false)])
        let gateway = FakeGateway()
        let store = await store(service, gateway: gateway)
        await store.open("general")
        gateway.isConnected = false
        #expect(!store.send("hello", to: "general"))
        store.toggleReaction("👍", on: message("a", at: 1))
        #expect(store.reactions(of: message("a", at: 1)).isEmpty)
        gateway.isConnected = true
        #expect(!store.send("  \n ", to: "general"))
        #expect(store.send("  hello\n", to: "general"))
        #expect(gateway.sent.last == .sendMessage(channelId: "general", content: "hello"))
    }

    @Test func editsDeletionsAndChannelChangesApply() async {
        let service = FakeService()
        service.setPages("general", [MessagesPage(items: [message("a", at: 1), message("b", at: 2)], cursor: nil, hasMore: false)])
        let gateway = FakeGateway()
        let store = await store(service, gateway: gateway)
        await store.open("general")

        store.handle(.messageEdit(messageId: "a", content: "fixed", editedAt: "2026-12-07T00:00:00Z"))
        #expect(store.histories["general"]?.messages.first?.content == "fixed")
        store.handle(.messageDelete(messageId: "b", channelId: "general"))
        #expect(store.histories["general"]?.messages.map(\.id) == ["a"])
        // Messages for a channel nobody opened wait for its history to load.
        store.handle(.message(message("z", at: 9, in: "builds")))
        #expect(store.histories["builds"] == nil)

        store.handle(.channelCreated(Channel(id: "lounge", serverId: "s", name: "lounge", type: .text, position: 3)))
        #expect(gateway.sent.last == .joinChannel(channelId: "lounge"))
        store.handle(.channelUpdate(channelId: "lounge", name: "lounge-2"))
        #expect(store.channel("lounge")?.name == "lounge-2")
        store.handle(.channelDeleted(channelId: "lounge", serverId: "s"))
        #expect(store.channel("lounge") == nil)

        store.handle(.error("Message too long"))
        #expect(store.notice == "Message too long")
        #expect(store.send("shorter", to: "general"))
        #expect(store.notice == nil)
    }

    @Test func aChannelOpenedBeforeAReconnectLoadsAgain() async {
        let service = FakeService()
        service.setPages("general", [MessagesPage(items: [message("a", at: 1)], cursor: nil, hasMore: false)])
        service.setPages("builds", [MessagesPage(items: [message("q", at: 1, in: "builds")], cursor: nil, hasMore: false)])
        let store = await store(service)
        await store.open("builds")
        store.close("builds")
        await store.open("general")
        store.gatewayConnected()
        #expect(await eventually { service.requests.filter { $0.channel == "general" }.count == 2 })
        await store.open("builds")
        #expect(service.requests.filter { $0.channel == "builds" }.count == 2)
    }

    @Test func namesComeFromMembers() async {
        let store = await store()
        #expect(store.name(of: "maya") == "maya")
        #expect(store.name(of: "gone") == "Someone")
        store.handle(.profileUpdate(userId: "maya", username: "maya-2", image: .some("https://x/a.png")))
        #expect(store.name(of: "maya") == "maya-2")
        #expect(store.image(of: "maya") == "https://x/a.png")
    }
}
