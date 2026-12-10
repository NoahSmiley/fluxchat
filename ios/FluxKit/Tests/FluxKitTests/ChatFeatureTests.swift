import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

/// The chat's features past reading and writing: drafts kept on disk, the cache a cold start shows,
/// where the "New" divider goes, the search's query, replies that nudge toward a thread, polls'
/// checks, what a message's sheet offers, and pins, jumps and following through the store.
@MainActor
@Suite struct ChatFeatureTests {
    // MARK: Drafts

    @Test func draftsOutliveTheStoreAndBlanksAreNone() async throws {
        let file = FileManager.default.temporaryDirectory.appending(path: "drafts-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let drafts = DraftStore(file: file, delay: .milliseconds(1))
        drafts["general"] = "half a thought"
        drafts["builds"] = "   \n"
        drafts["t-1"] = "in the thread"
        #expect(drafts.keys == ["general", "t-1"])
        drafts.flush()

        // The next launch reads them back.
        let again = DraftStore(file: file)
        #expect(again["general"] == "half a thought")
        #expect(again["t-1"] == "in the thread")
        #expect(again["builds"] == nil)

        // Clearing one, then all of them: the file goes.
        again["general"] = ""
        again["t-1"] = nil
        again.flush()
        #expect(!FileManager.default.fileExists(atPath: file.path))
        #expect(DraftStore(file: file).keys.isEmpty)
    }

    @Test func draftsWaitForTypingToSettleBeforeWriting() async throws {
        let file = FileManager.default.temporaryDirectory.appending(path: "drafts-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let drafts = DraftStore(file: file, delay: .milliseconds(50))
        drafts["general"] = "h"
        drafts["general"] = "he"
        drafts["general"] = "hey"
        #expect(!FileManager.default.fileExists(atPath: file.path))
        #expect(await eventually { DraftStore(file: file)["general"] == "hey" })
        drafts.forget()
        #expect(!FileManager.default.fileExists(atPath: file.path))
    }

    // MARK: The cache

    @Test func aSnapshotKeepsReactionsThreadsAndWhereAChannelBegins() async throws {
        let service = FakeService()
        service.setPages("general", [MessagesPage(items: [message("m1", at: 1), message("m2", at: 2)], cursor: nil, hasMore: false,
                                                  reactions: [Reaction(messageId: "m1", userId: "maya", emoji: "🔥")])])
        service.setPages("builds", [MessagesPage(items: [message("b1", at: 1, in: "builds")], cursor: "x", hasMore: true)])
        let thread = ChatThread(id: "t1", serverId: "s", parentChannelId: "general", name: "Plans", starterMessageId: "m1",
                                creatorId: "me", createdAt: "2026-12-07T12:00:00Z", lastMessageAt: "2026-12-07T12:00:00Z",
                                following: true)
        service.threadList = [thread]
        let store = ChatStore(me: User(id: "me", username: "noah"), service: service, gateway: FakeGateway())
        await store.load()
        await store.open("general")
        await store.loadNewest("builds")
        #expect(store.isFollowing("t1"))

        // Through JSON, as the phone keeps it between launches.
        let snapshot = try #require(store.snapshot())
        let kept = try JSONDecoder().decode(ChatSnapshot.self, from: JSONEncoder().encode(snapshot))
        let cold = ChatStore(me: User(id: "me", username: "noah"), service: FakeService(), gateway: FakeGateway())
        cold.restore(kept)
        #expect(cold.histories["general"]?.messages.map(\.id) == ["m1", "m2"])
        #expect(cold.reactions(of: message("m1", at: 1)).map(\.emoji) == ["🔥"])
        // general was all there: its start shows at once; builds has more before it.
        #expect(cold.histories["general"]?.hasMore == false)
        #expect(cold.histories["builds"]?.hasMore == true)
        #expect(cold.thread("t1")?.name == "Plans")
        #expect(cold.isFollowing("t1"))
    }

    @Test func aSnapshotFromBeforeReactionsWereKeptStillOpens() throws {
        let old = #"""
        {"community":{"id":"s","name":"flux","ownerId":"maya"},"channels":[],"members":[],"customEmojis":[],"readStates":[],
         "messages":{"general":[{"id":"m1","channelId":"general","senderId":"maya","content":"hi","createdAt":"2026-12-07T10:00:00Z"}]}}
        """#
        let snapshot = try JSONDecoder().decode(ChatSnapshot.self, from: Data(old.utf8))
        let store = ChatStore(me: User(id: "me", username: "noah"), service: FakeService(), gateway: FakeGateway())
        store.restore(snapshot)
        #expect(store.histories["general"]?.messages.count == 1)
        #expect(store.histories["general"]?.hasMore == true)
    }

    // MARK: Reading

    @Test func theNewDividerFollowsTheServersReadPoint() {
        let messages = [message("m1", at: 1), message("m2", at: 2, from: "me"), message("m3", at: 3), message("m4", at: 4)]
        // Read to m1 (on any device): the first from someone else after it.
        #expect(Unread.firstUnread(in: messages, after: ReadState(channelId: "general", lastReadMessageId: "m1"), me: "me", hasOlder: true) == "m3")
        // Read to the newest: nothing.
        #expect(Unread.firstUnread(in: messages, after: ReadState(channelId: "general", lastReadMessageId: "m4"), me: "me", hasOlder: false) == nil)
        // By time when the message itself isn't loaded.
        let readAt = message("x", at: 2).createdAt
        #expect(Unread.firstUnread(in: messages, after: ReadState(channelId: "general", lastReadAt: readAt), me: "me", hasOlder: true) == "m3")
        // A read point older than all that is loaded, with more before it: no divider it can't place.
        let long = message("x", at: 0).createdAt
        #expect(Unread.firstUnread(in: Array(messages.dropFirst()), after: ReadState(channelId: "general", lastReadAt: long), me: "me", hasOlder: true) == nil)
        // Never read: no divider, as the desktop draws none without a point it last saw.
        #expect(Unread.firstUnread(in: messages, after: ReadState(channelId: "general"), me: "me", hasOlder: false) == nil)
        // What arrived while the channel was open isn't unread.
        let opened = Timestamp.parse(message("x", at: 2).createdAt)!
        #expect(Unread.firstUnread(in: messages, after: ReadState(channelId: "general", lastReadMessageId: "m1"), me: "me", hasOlder: true, openedAt: opened) == nil)
        #expect(Unread.count(from: "m3", in: messages, me: "me") == 2)
    }

    @Test func openingAChannelKeepsWhereItWasReadTo() async {
        let service = FakeService()
        service.states = [ReadState(channelId: "general", lastReadMessageId: "m1", unread: true)]
        service.setPages("general", [MessagesPage(items: [message("m1", at: 1), message("m2", at: 2)], cursor: nil, hasMore: false)])
        let store = ChatStore(me: User(id: "me", username: "noah"), service: service, gateway: FakeGateway())
        await store.load()
        await store.open("general")
        // Read now, but the divider stays where the reading began.
        #expect(!store.readState("general").unread)
        #expect(store.unreadMarker(in: "general") == "m2")
    }

    /// A cold start opens on the snapshot before the server has said where things were read to:
    /// the divider waits for the server's read point, and nothing is acknowledged until then.
    @Test func aColdStartPlacesTheDividerFromTheServerNotTheSnapshot() async throws {
        let service = FakeService()
        service.states = [ReadState(channelId: "general", lastReadMessageId: "m1", unread: true)]
        let messages = [message("m1", at: 1), message("m2", at: 2), message("m3", at: 3)]
        service.setPages("general", [MessagesPage(items: messages, cursor: nil, hasMore: false)])
        let gateway = FakeGateway()
        let store = ChatStore(me: User(id: "me", username: "noah"), service: service, gateway: gateway)
        let community = try #require(try await service.servers().first)
        store.restore(ChatSnapshot(community: community, channels: FakeService.standardChannels, members: [], customEmojis: [],
                                   readStates: [ReadState(channelId: "general")], messages: ["general": messages]))
        await store.open("general")
        #expect(store.unreadMarker(in: "general") == nil)
        #expect(!gateway.sent.contains { if case .ack = $0 { true } else { false } })
        await store.load()
        #expect(store.unreadMarker(in: "general") == "m2")
        #expect(gateway.sent.contains(.ack(channelId: "general", messageId: "m3")))
    }

    // MARK: Search

    @Test func searchFiltersBecomeTheServersQuery() {
        var filters = SearchFilters()
        #expect(filters.query("  ").isEmpty)
        filters.from = .init(userId: "u-maya", username: "maya")
        filters.place = .init(id: "general", name: "general")
        filters.has = "image"
        filters.mentions = .init(userId: "u-tim", username: "tim")
        filters.setDate(.after, "2026-12-01")
        let items = filters.query(" keys ").queryItems
        #expect(items.map(\.name) == ["q", "sender_id", "channel_id", "has", "mentions_username", "after"])
        #expect(items.map(\.value) == ["keys", "u-maya", "general", "image", "tim", "2026-12-01"])
        #expect(filters.summary == ["from maya", "in general", "has image", "mentions tim", "after 2026-12-01"])
        #expect(!filters.unused.contains(.from))
        filters.remove(.from)
        #expect(filters.unused.first == .from)
        #expect(filters.query("").queryItems.first?.name == "channel_id")
    }

    @Test func filterTagsNameAPersonByUsernameNotNickname() {
        let maya = Member(userId: "u-maya", serverId: "s", role: "member", username: "maya", nickname: "Maya R")
        let tim = Member(userId: "u-tim", serverId: "s", role: "member", username: "tim", nickname: "Timothy")
        let filters = SearchFilters(from: .init(maya), mentions: .init(tim), place: .init(id: "general", name: "general"))
        #expect(filters.from == .init(userId: "u-maya", username: "maya"))
        // The desktop's tag order: from, in, has, mentions; each person by their username.
        #expect(filters.tags.map(\.key) == [.from, .in, .mentions])
        #expect(filters.tags.map(\.value) == ["maya", "general", "tim"])
        #expect(filters.summary == ["from maya", "in general", "mentions tim"])
        // The server is asked by id and by username, never by the nickname.
        let items = filters.query("").queryItems
        #expect(items.map(\.value) == ["u-maya", "general", "tim"])
        #expect(!items.contains { $0.value == "Maya R" || $0.value == "Timothy" })
    }

    @Test func typedKeywordsOpenTheirSuggestions() {
        #expect(SearchText.trigger("keys from:ma")?.key == .from)
        #expect(SearchText.trigger("keys from:ma")?.partial == "ma")
        #expect(SearchText.trigger("HAS:")?.key == .has)
        #expect(SearchText.trigger("nofrom:x") == nil)
        #expect(SearchText.trigger("from:maya done") == nil)
        #expect(SearchText.dropTrigger("keys from:ma") == "keys")
        let members = [Member(userId: "1", serverId: "s", role: "member", username: "maya", nickname: "Maya R"),
                       Member(userId: "2", serverId: "s", role: "member", username: "tim")]
        #expect(SearchText.member(named: "@Maya", among: members)?.userId == "1")
        #expect(SearchText.member(named: "maya r", among: members) == nil)
        #expect(SearchText.members(matching: "r", among: members).map(\.username) == ["maya"])
        #expect(SearchText.day(SearchText.date("2026-03-04")!) == "2026-03-04")
    }

    @Test func resultsMarkTheWordsThatStartWithTheQuerys() {
        #expect(SearchTerms.terms("Don't panic") == ["don", "panic"])
        #expect(SearchTerms.terms("a") == ["a"])
        let text = "Café plans: the PANICKED plan"
        let marked = SearchTerms.matches(in: text, terms: SearchTerms.terms("cafe plan")).map { String(text[$0]) }
        #expect(marked == ["Café", "plans", "plan"])
        let merged = SearchText.merged([[message("a", at: 1), message("b", at: 3)], [message("b", at: 3), message("c", at: 2)]])
        #expect(merged.map(\.id) == ["b", "c", "a"])
    }

    // MARK: Replies and threads

    @Test func threeRepliesWithinTheHourNudgeTowardAThread() throws {
        let now = Date(timeIntervalSince1970: 1_796_600_000 + 600)
        let question = message("q", at: 1, "Who has the keys?")
        var messages = [question]
        for (index, who) in ["tim", "rae", "lou"].enumerated() {
            messages.append(message("r\(index)", at: 10 + index, from: who, "> @maya: Who has the keys?\nnot me"))
        }
        let replyOf = { (m: Message) in Replies.parse(m.content).reply }
        let ids = ["maya": "maya"]
        #expect(Nudges.nudged(messages, replyOf: replyOf, userIdOf: { ids[$0] }, now: now) == ["q"])
        // Two replies aren't enough; nor are replies over an hour old.
        #expect(Nudges.nudged(Array(messages.dropLast()), replyOf: replyOf, userIdOf: { ids[$0] }, now: now).isEmpty)
        #expect(Nudges.nudged(messages, replyOf: replyOf, userIdOf: { ids[$0] }, now: now.addingTimeInterval(7200)).isEmpty)
        // One with a thread already has its place.
        var threaded = messages
        threaded[0].thread = ChatThread(id: "t", serverId: "s", parentChannelId: "general", name: "x", starterMessageId: "q",
                                        creatorId: "maya", createdAt: question.createdAt, lastMessageAt: question.createdAt)
        #expect(Nudges.nudged(threaded, replyOf: replyOf, userIdOf: { ids[$0] }, now: now).isEmpty)
        // The quote leads to the message it answers.
        let reply = try #require(replyOf(messages[2]))
        #expect(Nudges.replyTarget(in: messages, before: 2, reply: reply, authorId: "maya")?.id == "q")
    }

    // MARK: Polls

    @Test func createPollChecksWhatTheServerTakes() {
        #expect(!PollText.check(question: "", answers: ["a", "b"]).ok)
        #expect(!PollText.check(question: "Lunch?", answers: ["Tacos", " "]).ok)
        let ok = PollText.check(question: " Lunch? ", answers: ["Tacos ", "", "Ramen"])
        #expect(ok.ok)
        #expect(ok.answers == ["Tacos", "Ramen"])
        let twice = PollText.check(question: "Lunch?", answers: ["Tacos", "tacos"])
        #expect(twice.repeats == [1])
        #expect(twice.error == "Each answer can be given only once.")
        #expect(PollText.check(question: "Q", answers: ["a", String(repeating: "x", count: 56)]).error != nil)
        #expect(PollText.status(voterCount: 1, ended: false, secondsLeft: 3 * 3600) == "1 vote \u{00B7} 3 hours left")
        #expect(PollText.status(voterCount: 4, ended: true, secondsLeft: 0) == "Ended \u{00B7} 4 votes")
        let names = ["u1": "tim", "u2": "maya"]
        #expect(PollText.chosenBy(["u1", "me", "u2"], me: "me") { names[$0] ?? "?" } == "You, tim and maya")
        #expect(PollText.chosenBy((0..<10).map { "x\($0)" }, me: "me") { $0 }.hasSuffix("and 3 more"))
        #expect(Reactors.names(["noah", "tim", "maya", "lou"]) == "noah, tim and 2 others")
    }

    @Test func postingAndEndingAPollGoOverTheGateway() async {
        let gateway = FakeGateway()
        let store = ChatStore(me: User(id: "me", username: "noah"), service: FakeService(), gateway: gateway)
        await store.load()
        #expect(store.post(NewPoll(question: "Lunch?", answers: ["Tacos", "Ramen"], durationHours: 4), in: "general"))
        guard case let .postPoll(channelId, poll, _)? = gateway.sent.last else { return #expect(Bool(false)) }
        #expect(channelId == "general")
        #expect(poll.durationHours == 4)
        let json = try! ClientEvent.postPoll(channelId: "c", poll: NewPoll(question: "Q", answers: ["a", "b"])).json()
        #expect(json == #"{"channelId":"c","content":"Q","poll":{"answers":["a","b"],"durationHours":24,"multi":false,"question":"Q"},"type":"send_message"}"#)
        // Only its author (or an admin) ends it.
        var mine = message("p", at: 1, from: "me")
        mine.poll = Poll(question: "Q", answers: ["a", "b"], multi: false, endsAt: "2099-01-01T00:00:00Z", ended: false, voterCount: 0, results: nil)
        let theirs = Message(id: "p2", channelId: "general", senderId: "maya", content: "Q", createdAt: mine.createdAt, poll: mine.poll)
        #expect(store.endPoll(mine))
        #expect(gateway.sent.last == .pollEnd(messageId: "p"))
        #expect(!store.endPoll(theirs))
    }

    // MARK: What a message offers

    @Test func theSheetOffersWhatTheDesktopsMenuDoes() {
        var own = message("m", at: 1, from: "me", "see https://flux.example")
        let mine = MessageCapabilities.of(own, me: "me", isAdmin: false, inThread: false, sticker: false,
                                          links: ["https://flux.example"], hasEmbeds: true)
        #expect(mine.canEdit && mine.canDelete && mine.hasText && mine.canThread && mine.canRemoveEmbeds)
        #expect(!mine.canPin && !mine.canReply && mine.canForward)
        #expect(mine.links == ["https://flux.example"])

        let theirs = MessageCapabilities.of(message("t", at: 1), me: "me", isAdmin: false, inThread: true, sticker: false)
        #expect(!theirs.canEdit && !theirs.canDelete && theirs.canReply && !theirs.canThread)

        // Admins delete and pin anyone's (not in a thread); stickers and polls have no text to edit.
        let admin = MessageCapabilities.of(message("t", at: 1), me: "me", isAdmin: true, inThread: false, sticker: true)
        #expect(admin.canDelete && admin.canPin && !admin.hasText && !admin.canEdit)
        own.poll = Poll(question: "Q", answers: ["a", "b"], multi: false, endsAt: "2099-01-01T00:00:00Z", ended: false, voterCount: 0, results: nil)
        let poll = MessageCapabilities.of(own, me: "me", isAdmin: false, inThread: false, sticker: false)
        #expect(!poll.canEdit && poll.canEndPoll)
        own.pinnedAt = "2026-12-07T10:00:00Z"
        own.thread = ChatThread(id: "t", serverId: "s", parentChannelId: "general", name: "x", starterMessageId: "m",
                                creatorId: "me", createdAt: own.createdAt, lastMessageAt: own.createdAt)
        let threaded = MessageCapabilities.of(own, me: "me", isAdmin: true, inThread: false, sticker: false, following: true)
        #expect(threaded.pinned && threaded.hasThread && threaded.followingThread)
    }

    /// Copy link and Open link take the links as the text draws them, in order, by the address a
    /// browser gives them: not one in a spoiler or in code; a `<url>` is a link all the same. A
    /// masked link asks before it opens, unless the text spells its address out too.
    @Test func openLinkAsksFirstOnlyForAnAddressTheTextHides() {
        let blocks = Markdown.parse(
            "see https://a.example, [the plan](https://plan.example/q) ||https://hidden.example|| "
                + "`https://code.example` <https://quiet.example> [again](https://a.example) [twice](https://plan.example/q)"
        )
        let shown = MessageCapabilities.shownLinks(blocks)
        #expect(shown.links == ["https://a.example/", "https://plan.example/q", "https://quiet.example/"])
        #expect(shown.masked == ["https://plan.example/q"])

        let caps = MessageCapabilities.of(message("m", at: 1), me: "me", isAdmin: false, inThread: false, sticker: false,
                                          links: shown.links, maskedLinks: shown.masked.union(["https://elsewhere.example/"]))
        #expect(caps.maskedLinks == ["https://plan.example/q"])
        #expect(MessageCapabilities.shownLinks(Markdown.parse("> - [deep](https://deep.example/x)")).links == ["https://deep.example/x"])
    }

    // MARK: Through the store

    @Test func pinsFollowThePinsTheServerAnnounces() async {
        let service = FeatureService()
        let pinned = message("m1", at: 1)
        service.pinned = [pinned]
        let gateway = FakeGateway()
        let store = ChatStore(me: User(id: "me", username: "noah"), service: service, gateway: gateway)
        await store.load()
        await store.loadPins("general")
        #expect(store.pins["general"]?.messages?.map(\.id) == ["m1"])
        store.setPinned(pinned, false)
        #expect(gateway.sent.last == .unpinMessage(messageId: "m1"))
        store.handle(.messagePin(messageId: "m1", channelId: "general", pinnedAt: nil, pinnedBy: nil))
        #expect(store.pins["general"]?.messages?.isEmpty == true)
        // An edit reaches a pin's copy too.
        service.pinned = [message("m2", at: 2)]
        await store.loadPins("general")
        store.handle(.messageEdit(messageId: "m2", content: "fixed", editedAt: "2026-12-07T10:00:00Z"))
        #expect(store.pins["general"]?.messages?.first?.content == "fixed")
    }

    @Test func aJumpLoadsHistoryBackToTheMessage() async {
        let service = FeatureService()
        service.setPages("general", [MessagesPage(items: (50..<100).map { message("m\($0)", at: $0) }, cursor: "c", hasMore: true)])
        service.backTo = MessagesPage(items: (5..<50).map { message("m\($0)", at: $0) }, cursor: "d", hasMore: true)
        let store = ChatStore(me: User(id: "me", username: "noah"), service: service, gateway: FakeGateway())
        await store.load()
        #expect(await store.jump(to: JumpTarget(message("m10", at: 10))))
        #expect(store.jumpTarget?.messageId == "m10")
        #expect(store.histories["general"]?.messages.first?.id == "m5")
        #expect(store.histories["general"]?.messages.count == 95)
        store.jumped()
        #expect(store.jumpTarget == nil)
        // One newer than the oldest held that isn't there was deleted.
        #expect(!(await store.jump(to: JumpTarget(channelId: "general", messageId: "gone", createdAt: message("x", at: 60).createdAt))))
        #expect(store.notice == "That message was deleted.")
    }

    @Test func followingAThreadFollowsTheServer() async {
        let service = FeatureService()
        service.failFollow = true
        let store = ChatStore(me: User(id: "me", username: "noah"), service: service, gateway: FakeGateway())
        await store.load()
        await store.setFollowing("t1", true)
        // Refused: put back.
        #expect(!store.isFollowing("t1"))
        service.failFollow = false
        await store.setFollowing("t1", true)
        #expect(store.isFollowing("t1"))
        // Archived by the cleanup: following ends.
        let thread = ChatThread(id: "t1", serverId: "s", parentChannelId: "general", name: "x", starterMessageId: nil,
                                creatorId: "maya", createdAt: "2026-12-07T12:00:00Z", lastMessageAt: "2026-12-07T12:00:00Z")
        store.handle(.threadUpdate(thread))
        #expect(store.isFollowing("t1"))
        var archived = thread
        archived.archived = true
        store.handle(.threadUpdate(archived))
        #expect(!store.isFollowing("t1"))
        // Posting in one follows it.
        store.handle(.message(message("x", at: 1, from: "me", in: "t1")))
        #expect(store.isFollowing("t1"))
    }

    @Test func archivedThreadsPageAndSearch() async {
        let service = FeatureService()
        let make = { (id: String) in
            ChatThread(id: id, serverId: "s", parentChannelId: "general", name: "Thread \(id)", starterMessageId: nil,
                       creatorId: "maya", createdAt: "2026-12-07T12:00:00Z", lastMessageAt: "2026-12-07T12:00:00Z", archived: true)
        }
        service.archivedPages = [nil: ThreadPage(items: [make("a"), make("b")], cursor: "c1", hasMore: true),
                                 "c1": ThreadPage(items: [make("c")], cursor: nil, hasMore: false)]
        let store = ChatStore(me: User(id: "me", username: "noah"), service: service, gateway: FakeGateway())
        await store.load()
        await store.loadArchived("general")
        #expect(store.archived?.items.map(\.id) == ["a", "b"])
        await store.loadArchived("general", more: true)
        #expect(store.archived?.items.map(\.id) == ["a", "b", "c"])
        #expect(store.archived?.hasMore == false)
        await store.loadArchived("general", search: " plans ")
        #expect(service.searched.last == "plans")
    }

    @Test func nicknamesShowAndFollowTheirEvents() async {
        let store = ChatStore(me: User(id: "me", username: "noah"), service: FakeService(), gateway: FakeGateway())
        await store.load()
        store.handle(.memberNicknameUpdated(serverId: "s", userId: "maya", nickname: "Captain"))
        #expect(store.displayName(of: "maya") == "Captain")
        #expect(store.name(of: "maya") == "maya")
        #expect(store.markupContext.nicknames == ["maya": "Captain"])
        #expect(store.displayName(username: "maya") == "Captain")
        store.handle(.memberNicknameUpdated(serverId: "s", userId: "maya", nickname: nil))
        #expect(store.displayName(of: "maya") == "maya")
    }

    @Test func adminsDeleteAnyonesMessage() async {
        let gateway = FakeGateway()
        let member = ChatStore(me: User(id: "me", username: "noah"), service: FakeService(), gateway: gateway)
        await member.load()
        #expect(!member.delete(message("m", at: 1)))
        let owner = ChatStore(me: User(id: "maya", username: "maya"), service: FakeService(), gateway: gateway)
        await owner.load()
        #expect(owner.isAdmin)
        #expect(owner.delete(message("m", at: 1, from: "me")))
        #expect(gateway.sent.last == .deleteMessage(messageId: "m"))
    }

    @Test func forwardingSendsTheForwardThenTheNote() async {
        let gateway = FakeGateway()
        let store = ChatStore(me: User(id: "me", username: "noah"), service: FakeService(), gateway: gateway)
        await store.load()
        #expect(store.forward(message("m", at: 1), to: "builds", note: " look "))
        #expect(gateway.sent.suffix(2).first == .forwardMessage(messageId: "m", channelId: "builds"))
        guard case let .sendMessage(channelId, content, _, _)? = gateway.sent.last else { return #expect(Bool(false)) }
        #expect(channelId == "builds" && content == "look")
        #expect(try! ClientEvent.forwardMessage(messageId: "m", channelId: "c").json() == #"{"channelId":"c","messageId":"m","type":"forward_message"}"#)
        #expect(try! ClientEvent.suppressEmbeds(messageId: "m").json() == #"{"messageId":"m","type":"suppress_embeds"}"#)
    }
}

/// The server for the features: pins, a page back to a message, following and archived threads.
final class FeatureService: ChatService, @unchecked Sendable {
    private let base = FakeService()
    var pinned: [Message] = []
    var backTo = MessagesPage(items: [], cursor: nil, hasMore: false)
    var failFollow = false
    var archivedPages: [String?: ThreadPage] = [:]
    var searched: [String?] = []

    func setPages(_ channel: String, _ pages: [MessagesPage]) { base.setPages(channel, pages) }

    func servers() async throws -> [Server] { try await base.servers() }
    func channels(serverId: String) async throws -> [Channel] { try await base.channels(serverId: serverId) }
    func members(serverId: String) async throws -> [Member] { try await base.members(serverId: serverId) }
    func customEmojis(serverId: String) async throws -> [CustomEmoji] { [] }
    func emojiFavorites() async throws -> EmojiFavorites { try await base.emojiFavorites() }
    func messages(channelId: String, before cursor: String?) async throws -> MessagesPage {
        try await base.messages(channelId: channelId, before: cursor)
    }
    func pins(channelId: String) async throws -> [Message] { pinned }
    func messages(channelId: String, before cursor: String?, backTo: String) async throws -> MessagesPage { self.backTo }

    struct Refused: Error {}

    func followThread(_ id: String, follow: Bool) async throws {
        if failFollow { throw Refused() }
    }

    func archivedThreads(serverId: String, channelId: String, before: String?, search: String?) async throws -> ThreadPage {
        searched.append(search)
        return archivedPages[before] ?? ThreadPage(items: [], cursor: nil, hasMore: false)
    }
}
