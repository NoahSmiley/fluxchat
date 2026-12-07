import Foundation
import FluxProtocol

/// A row of a channel's message list: a day divider, or a message that heads its group or
/// follows it. The desktop's rules (src/components/chat/messageGroups.ts): one sender within five
/// minutes is one group, and a new day starts a new one.
public struct TimelineItem: Identifiable, Equatable, Sendable {
    public enum Kind: Equatable, Sendable {
        case day(String)
        /// `head`: the first of its group, with the avatar, name and time.
        case message(Message, head: Bool)
    }

    public let id: String
    public let kind: Kind
}

public enum Timeline {
    public static let groupWindow: TimeInterval = 5 * 60

    /// The list's rows for messages ordered oldest first. `forceHead` starts a group at a message
    /// whatever came before (a reply shows its quote above its header).
    public static func items(
        _ messages: [Message],
        now: Date = Date(),
        calendar: Calendar = .current,
        locale: Locale = .current,
        forceHead: (Message) -> Bool = { _ in false }
    ) -> [TimelineItem] {
        var items: [TimelineItem] = []
        items.reserveCapacity(messages.count + 4)
        var previous: (sender: String, time: Date)?
        var previousDay: Date?
        for message in messages {
            let time = Timestamp.parse(message.createdAt) ?? now
            let day = calendar.startOfDay(for: time)
            var interrupted = false
            if day != previousDay {
                items.append(TimelineItem(id: "day-\(Int(day.timeIntervalSince1970))", kind: .day(dayLabel(time, now: now, calendar: calendar, locale: locale))))
                previousDay = day
                interrupted = true
            }
            let continues = !interrupted
                && previous?.sender == message.senderId
                && previous.map { time.timeIntervalSince($0.time) <= groupWindow } == true
                && !forceHead(message)
            items.append(TimelineItem(id: message.id, kind: .message(message, head: !continues)))
            previous = (message.senderId, time)
        }
        return items
    }

    /// "Today", "Yesterday", "Monday, November 30", or with the year when it isn't this one.
    public static func dayLabel(_ date: Date, now: Date = Date(), calendar: Calendar = .current, locale: Locale = .current) -> String {
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)).day ?? 0
        if days == 0 { return "Today" }
        if days == 1 { return "Yesterday" }
        var style = Date.FormatStyle(locale: locale, calendar: calendar, timeZone: calendar.timeZone)
        if calendar.component(.year, from: date) == calendar.component(.year, from: now) {
            style = style.weekday(.wide).month(.wide).day()
        } else {
            style = style.month(.wide).day().year()
        }
        return date.formatted(style)
    }

    /// "3:41 PM" (or "15:41" where the locale writes 24 hours).
    public static func clock(_ date: Date, calendar: Calendar = .current, locale: Locale = .current) -> String {
        date.formatted(Date.FormatStyle(date: .omitted, time: .shortened, locale: locale, calendar: calendar, timeZone: calendar.timeZone))
    }
}
