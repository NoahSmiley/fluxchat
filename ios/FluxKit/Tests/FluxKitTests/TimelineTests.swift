import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

@Suite struct TimelineTests {
    var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        return calendar
    }

    let locale = Locale(identifier: "en_US")

    func at(_ text: String) -> Date { Timestamp.parse(text)! }

    func shape(_ items: [TimelineItem]) -> [String] {
        items.map {
            switch $0.kind {
            case .day(let label): "day \(label)"
            case .message(let message, let head): head ? "head \(message.id)" : "  \(message.id)"
            }
        }
    }

    func message(_ id: String, _ time: String, _ sender: String) -> Message {
        Message(id: id, channelId: "c", senderId: sender, content: id, createdAt: time)
    }

    @Test func groupsOneSenderWithinFiveMinutes() {
        let messages = [
            message("a", "2026-12-07T10:00:00Z", "maya"),
            message("b", "2026-12-07T10:04:59Z", "maya"),
            message("c", "2026-12-07T10:09:59Z", "maya"),
            message("d", "2026-12-07T10:15:00Z", "maya"),
            message("e", "2026-12-07T10:15:30Z", "tim"),
            message("f", "2026-12-07T10:16:00Z", "maya"),
        ]
        let items = Timeline.items(messages, now: at("2026-12-07T20:00:00Z"), calendar: calendar, locale: locale)
        #expect(shape(items) == ["day Today", "head a", "  b", "  c", "head d", "head e", "head f"])
    }

    @Test func aNewDayStartsANewGroup() {
        let messages = [
            message("a", "2026-12-06T23:58:00Z", "maya"),
            message("b", "2026-12-07T00:01:00Z", "maya"),
        ]
        let items = Timeline.items(messages, now: at("2026-12-07T20:00:00Z"), calendar: calendar, locale: locale)
        #expect(shape(items) == ["day Yesterday", "head a", "day Today", "head b"])
    }

    @Test func daysReadAsTheDesktopWritesThem() {
        let now = at("2026-12-07T12:00:00Z")
        #expect(Timeline.dayLabel(at("2026-12-07T01:00:00Z"), now: now, calendar: calendar, locale: locale) == "Today")
        #expect(Timeline.dayLabel(at("2026-12-06T23:00:00Z"), now: now, calendar: calendar, locale: locale) == "Yesterday")
        #expect(Timeline.dayLabel(at("2026-11-30T12:00:00Z"), now: now, calendar: calendar, locale: locale) == "Monday, November 30")
        #expect(Timeline.dayLabel(at("2025-11-30T12:00:00Z"), now: now, calendar: calendar, locale: locale) == "November 30, 2025")
        let clock = Timeline.clock(at("2026-12-07T15:41:00Z"), calendar: calendar, locale: locale)
        #expect(clock.hasPrefix("3:41") && clock.hasSuffix("PM"))
    }
}

@Suite struct ChannelTreeTests {
    @Test func listsTheRecordedChannelsAsTheSidebarDoes() throws {
        let channels = try JSONDecoder().decode([Channel].self, from: fixture("rest/channels.json"))
        let rows = ChannelTree.rows(channels)
        #expect(rows.map(\.channel.name) == ["general", "projects", "builds"])
        #expect(rows.map(\.depth) == [0, 0, 1])
    }

    @Test func channelsBeforeCategoriesThenByPositionThenServerOrder() {
        let channels = [
            Channel(id: "cat", serverId: "s", name: "cat", type: .category, position: 0),
            Channel(id: "b", serverId: "s", name: "b", type: .text, position: 2),
            Channel(id: "a", serverId: "s", name: "a", type: .text, position: 1),
            Channel(id: "a2", serverId: "s", name: "a2", type: .text, position: 1),
            Channel(id: "inner", serverId: "s", name: "inner", type: .text, parentId: "cat", position: 0),
            Channel(id: "lost", serverId: "s", name: "lost", type: .text, parentId: "deleted", position: 5),
            Channel(id: "room", serverId: "s", name: "Room 1", type: .voice, position: 0, isRoom: true),
        ]
        #expect(ChannelTree.rows(channels).map(\.channel.id) == ["a", "a2", "b", "lost", "cat", "inner"])
    }
}

@Suite struct ReactionsTests {
    @Test func groupsInTheOrderReactionsCame() {
        let groups = Reactions.grouped([
            Reaction(messageId: "m", userId: "a", emoji: "🔥"),
            Reaction(messageId: "m", userId: "b", emoji: "👍"),
            Reaction(messageId: "m", userId: "c", emoji: "🔥"),
            Reaction(messageId: "m", userId: "c", emoji: "🔥"),
            Reaction(messageId: "n", userId: "a", emoji: "👍"),
        ])
        #expect(groups["m"]?.map(\.emoji) == ["🔥", "👍"])
        #expect(groups["m"]?.first?.userIds == ["a", "c"])
        #expect(groups["n"]?.map(\.count) == [1])
    }

    @Test func removingTheLastReactorRemovesTheChip() {
        let groups = [ReactionGroup(emoji: "👍", userIds: ["a"])]
        #expect(Reactions.removing("a", "👍", from: groups).isEmpty)
        #expect(Reactions.removing("b", "👍", from: groups) == groups)
        #expect(Reactions.removing("a", "🔥", from: groups) == groups)
    }
}
