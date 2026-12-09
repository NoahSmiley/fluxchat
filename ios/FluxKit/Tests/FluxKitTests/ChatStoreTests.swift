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
        #expect(gateway.sent.last?.withoutNonce == .sendMessage(channelId: "general", content: "hello"))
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

    /// After a reconnect the open channel catches up from its newest message; one opened before
    /// it loads again when it is next opened.
    @Test func aChannelOpenedBeforeAReconnectLoadsAgain() async {
        let service = FakeService()
        service.setPages("general", [MessagesPage(items: [message("a", at: 1)], cursor: nil, hasMore: false)])
        service.setPages("builds", [MessagesPage(items: [message("q", at: 1, in: "builds")], cursor: nil, hasMore: false)])
        let store = await store(service)
        await store.open("builds")
        store.close("builds")
        await store.open("general")
        store.gatewayConnected()
        #expect(await eventually { service.askedAfter == [message("a", at: 1).createdAt] })
        await store.open("builds")
        #expect(service.requests.filter { $0.channel == "builds" }.count == 2)
    }

    @Test func repliesQuoteTheOriginalAndOnlyYourOwnMessagesChange() async {
        let gateway = FakeGateway()
        let store = await store(gateway: gateway)
        let mayas = message("m1", at: 1, from: "maya", "@everyone the build is green")
        #expect(store.reply("  nice ", to: mayas, ping: true))
        #expect(gateway.sent.last?.withoutNonce == .sendMessage(channelId: "general", content: "> @maya: @\u{2060}everyone the build is green\nnice"))
        #expect(!store.reply("   ", to: mayas, ping: true))

        #expect(!store.edit(mayas, to: "mine now"))
        #expect(!store.delete(mayas))
        let mine = message("m2", at: 2, from: "me", "teh")
        #expect(store.edit(mine, to: " the "))
        #expect(gateway.sent.last == .editMessage(messageId: "m2", content: "the"))
        #expect(store.delete(mine))
        #expect(gateway.sent.last == .deleteMessage(messageId: "m2"))

        // Editing a reply changes its own text and keeps the quote.
        let myReply = message("m3", at: 3, from: "me", "> @maya: the build\nok")
        #expect(store.edit(myReply, to: "ok, on it"))
        #expect(gateway.sent.last == .editMessage(messageId: "m3", content: "> @maya: the build\nok, on it"))
    }

    @Test func typingGoesOutAtMostEveryTwoAndAHalfSecondsAndShowsWhoTypes() async {
        let gateway = FakeGateway()
        let store = await store(gateway: gateway)
        let start = Date()
        store.noteTyping(in: "general", now: start)
        store.noteTyping(in: "general", now: start.addingTimeInterval(1))
        store.noteTyping(in: "general", now: start.addingTimeInterval(2.6))
        #expect(gateway.sent.filter { $0 == .typingStart(channelId: "general") }.count == 2)
        store.stopTyping(in: "general")
        store.stopTyping(in: "general")
        #expect(gateway.sent.filter { $0 == .typingStop(channelId: "general") }.count == 1)

        store.handle(.typing(channelId: "general", userId: "maya", active: true))
        store.handle(.typing(channelId: "general", userId: "tim", active: true))
        store.handle(.typing(channelId: "general", userId: "me", active: true))
        #expect(store.typing["general"] == ["maya", "tim"])
        store.handle(.typing(channelId: "general", userId: "maya", active: false))
        #expect(store.typing["general"] == ["tim"])
        store.handle(.message(message("t1", at: 9, from: "tim")))
        #expect(store.typing["general"] == [])
    }

    @Test func yourStatusIsWhatYourOwnConnectionsHear() async {
        let gateway = FakeGateway()
        let store = await store(gateway: gateway)
        #expect(store.myStatus == "online")
        store.setStatus("dnd")
        #expect(gateway.sent.last == .updateStatus(status: "dnd"))
        #expect(store.myStatus == "dnd")
        // Others hear an invisible person as offline; their own connections hear invisible.
        store.handle(.presence(userId: "me", status: "invisible"))
        #expect(store.myStatus == "invisible")
        store.handle(.presence(userId: "me", status: "offline"))
        #expect(store.myStatus == "invisible")
        #expect(store.presence["me"] == "offline")
    }

    @Test func aReplyStartsItsOwnGroup() {
        let messages = [message("a", at: 1, from: "maya", "first"), message("b", at: 2, from: "maya", "> @tim: hi\nreply")]
        let items = Timeline.items(messages, forceHead: { Replies.parse($0.content).reply != nil })
        let heads = items.compactMap { item -> Bool? in
            if case .message(_, let head) = item.kind { return head }
            return nil
        }
        #expect(heads == [true, true])
    }

    @Test func namesComeFromMembers() async {
        let store = await store()
        #expect(store.name(of: "maya") == "maya")
        #expect(store.name(of: "gone") == "Someone")
        store.handle(.profileUpdate(userId: "maya", username: "maya-2", image: .some("https://x/a.png")))
        #expect(store.name(of: "maya") == "maya-2")
        #expect(store.image(of: "maya") == "https://x/a.png")
    }

    @Test func threadsAreListedSubscribedAndHangFromTheirMessages() async throws {
        let service = FakeService()
        let old = ChatThread(id: "t1", serverId: "s", parentChannelId: "general", name: "Plans", starterMessageId: "a",
                             creatorId: "maya", createdAt: "2026-12-07T12:00:00Z", lastMessageAt: "2026-12-07T12:00:00Z")
        service.threadList = [old]
        service.setPages("general", [MessagesPage(items: [message("a", at: 1), message("b", at: 2)], cursor: nil, hasMore: false)])
        let gateway = FakeGateway()
        let store = await store(service, gateway: gateway)
        #expect(store.activeThreads(in: "general").map(\.name) == ["Plans"])
        // A thread is a channel of its own: its messages arrive like any channel's.
        #expect(gateway.sent.contains(.joinChannel(channelId: "t1")))
        await store.open("general")
        let starter = try #require(store.histories["general"]?.messages.first)
        #expect(store.thread(startedBy: starter)?.id == "t1")

        // Someone writes in it; then it goes quiet and is archived, leaving the list but not its message.
        var busier = old
        busier.messageCount = 3
        busier.recentSenderIds = ["maya", "me"]
        store.handle(.threadUpdate(busier))
        #expect(store.thread(startedBy: starter)?.messageCount == 3)
        busier.archived = true
        store.handle(.threadUpdate(busier))
        #expect(store.activeThreads(in: "general").isEmpty)
        #expect(store.histories["general"]?.messages.first?.thread?.archived == true)

        // Starting one from another message; deleting it takes its card away.
        let second = try #require(store.histories["general"]?.messages.last)
        let started = try await store.startThread(from: second, name: "  ")
        #expect(started.name == "Thread" && store.thread(startedBy: second)?.id == started.id)
        #expect(gateway.sent.contains(.joinChannel(channelId: started.id)))
        store.handle(.threadDeleted(threadId: started.id, parentChannelId: "general", starterMessageId: second.id))
        #expect(store.histories["general"]?.messages.last?.thread == nil)
        #expect(store.thread(started.id) == nil)
    }

    @Test func roomsSayWhoIsInThem() async {
        let store = await store()
        #expect(store.rooms.map(\.name) == ["Room 1"])
        let maya = try! JSONDecoder().decode(VoiceParticipant.self, from: Data(#"{"userId":"maya","username":"maya"}"#.utf8))
        store.handle(.voiceState(channelId: "room", participants: [maya]))
        #expect(store.voiceStates["room"]?.map(\.userId) == ["maya"])
        store.handle(.voiceState(channelId: "room", participants: []))
        #expect(store.voiceStates["room"] == nil)
    }
}

extension ClientEvent {
    /// A send without its nonce (a fresh one each time), to compare.
    var withoutNonce: ClientEvent {
        if case let .sendMessage(channelId, content, attachmentIds, _) = self {
            return .sendMessage(channelId: channelId, content: content, attachmentIds: attachmentIds)
        }
        return self
    }
}
