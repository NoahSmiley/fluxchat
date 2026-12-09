import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

/// Home's list: each channel's newest message in a line, and how much of it is new.
@MainActor
@Suite struct RecentTests {
    let me = User(id: "me", username: "noah")

    func file(_ type: String) -> FluxProtocol.Attachment {
        FluxProtocol.Attachment(id: UUID().uuidString, uploaderId: "maya", filename: "f", contentType: type, size: 1, createdAt: "2026-12-09T10:00:00Z")
    }

    @Test func aLineSaysWhoAndWhatInOneLine() {
        func line(_ content: String, _ files: [FluxProtocol.Attachment] = []) -> String {
            RecentLine.text(of: Message(id: "m", channelId: "c", senderId: "maya", content: content,
                                        createdAt: "2026-12-09T10:00:00Z", attachments: files), author: "maya")
        }
        #expect(line("wipe is **tonight**\nyou in?") == "maya: wipe is tonight you in?")
        #expect(line("", [file("image/png")]) == "maya posted a photo")
        #expect(line("", [file("image/png"), file("image/jpeg")]) == "maya posted 2 photos")
        #expect(line("", [file("video/mp4")]) == "maya posted a clip")
        #expect(line("", [file("image/png"), file("application/pdf")]) == "maya posted 2 files")
        // Words win over what came with them.
        #expect(line("look at this", [file("image/png")]) == "maya: look at this")
    }

    @Test func timesReadAsAListOfConversationsSaysThem() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/Chicago")!
        let locale = Locale(identifier: "en_US")
        let now = Date(timeIntervalSince1970: 1_796_830_000)  // Wednesday, December 9, 2026, mid-morning
        func when(_ hoursAgo: Double) -> String {
            RecentLine.when(now.addingTimeInterval(-hoursAgo * 3600), now: now, calendar: calendar, locale: locale)
        }
        #expect(when(1).hasSuffix("AM"))
        #expect(when(24) == "Yesterday")
        #expect(when(24 * 3) == "Sun")
        #expect(when(24 * 10) == "Nov 29")
        #expect(when(24 * 400) == "Nov 4, 2025")
    }

    @Test func theNewCountReachesBackToTheReadPoint() async {
        let service = FakeService()
        service.setPages("general", [MessagesPage(items: [
            message("a", at: 1), message("b", at: 2), message("c", at: 3, from: "me"), message("d", at: 4), message("e", at: 5),
        ], cursor: nil, hasMore: true)])
        service.states = [ReadState(channelId: "general", lastReadAt: nil, lastReadMessageId: "b", unread: true, mentions: 1)]
        let store = ChatStore(me: me, service: service, gateway: FakeGateway())
        await store.load()
        await store.loadRecent()
        // After b: c is yours, d and e are new.
        #expect(store.unreadCount(in: "general") == 2)
        #expect(store.latestMessage(in: "general")?.id == "e")
        // Read past what is loaded: the count can't be told, so the list shows a dot.
        store.handle(.readState(channelId: "general", lastReadAt: nil, lastReadMessageId: "gone"))
        store.handle(.message(message("f", at: 6)))
        #expect(store.unreadCount(in: "general") == nil)
        #expect(store.readState("general").unread)
    }

    @Test func recentIsWhatIsUnreadAndTheLastWeek() async {
        let base = Date(timeIntervalSince1970: 1_796_600_000)
        let service = FakeService()
        service.setPages("general", [MessagesPage(items: [message("a", at: 1), message("b", at: 2)], cursor: nil, hasMore: false)])
        service.setPages("builds", [MessagesPage(items: [message("c", at: 3, in: "builds")], cursor: nil, hasMore: false)])
        service.states = [ReadState(channelId: "general", lastReadMessageId: "b", unread: false),
                          ReadState(channelId: "builds", lastReadMessageId: nil, unread: true, mentions: 0)]
        service.threadList = [ChatThread(id: "t", serverId: "s", parentChannelId: "general", name: "the plan", starterMessageId: "a",
                                         creatorId: "maya", createdAt: base.formatted(.iso8601),
                                         lastMessageAt: base.addingTimeInterval(3600).formatted(.iso8601))]
        let store = ChatStore(me: me, service: service, gateway: FakeGateway())
        await store.load()
        await store.loadRecent()

        // Within the day: the unread channel first, then the thread and general, newest first.
        #expect(store.recent(now: base.addingTimeInterval(7200)).map(\.id) == ["builds", "t", "general"])
        // Ten days on: general, read and quiet for a week, and the thread, a day old, drop out;
        // what is unread stays.
        #expect(store.recent(now: base.addingTimeInterval(10 * 24 * 3600)).map(\.id) == ["builds"])
        // A mention goes before everything.
        store.handle(.message(message("d", at: 4, "@noah look")))
        #expect(store.recent(now: base.addingTimeInterval(7200)).first?.id == "general")
    }

    @Test func recentLoadsEachTextChannelOnceAndNicknamesShow() async {
        let service = FakeService()
        service.setPages("general", [MessagesPage(items: [message("a", at: 1)], cursor: nil, hasMore: false)])
        service.setPages("builds", [MessagesPage(items: [message("b", at: 2, in: "builds")], cursor: nil, hasMore: false)])
        let store = ChatStore(me: me, service: service, gateway: FakeGateway())
        await store.load()
        await store.loadRecent()
        await store.loadRecent()
        // The category and the room have no messages to ask for; loaded ones aren't asked again.
        #expect(Set(service.requests.map(\.channel)) == ["general", "builds"])
        #expect(service.requests.count == 2)
        #expect(store.latestMessage(in: "builds")?.id == "b")
        #expect(store.displayName(of: "maya") == "maya")
    }
}
