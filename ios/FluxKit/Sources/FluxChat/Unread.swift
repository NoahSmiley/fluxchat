import Foundation
import FluxProtocol

/// Where a channel's unread messages begin, for the "New" divider (messageGroups.ts
/// firstUnreadAfter), and how many came while you read further up ("Jump to present").
///
/// The desktop marks the divider from the newest message that window saw. Here it is the read
/// point the server keeps for every device, as it stood when the channel was opened: what was read
/// on the computer isn't new on the phone.
public enum Unread {
    /// The first message from someone else after the read point, sent no later than `openedAt`
    /// (what arrives while the channel is on screen isn't unread). Nil when nothing is, or the
    /// read point is older than everything loaded and more is older still (the divider would
    /// claim a start it can't see).
    public static func firstUnread(
        in messages: [Message], after state: ReadState, me: String, hasOlder: Bool, openedAt: Date? = nil
    ) -> String? {
        guard !messages.isEmpty else { return nil }
        var from: Int
        if let id = state.lastReadMessageId, let index = messages.lastIndex(where: { $0.id == id }) {
            from = index + 1
        } else if let readAt = state.lastReadAt.flatMap(Timestamp.parse) {
            guard let first = messages.first.flatMap({ Timestamp.parse($0.createdAt) }), first <= readAt || !hasOlder else { return nil }
            from = messages.firstIndex { (Timestamp.parse($0.createdAt) ?? .distantPast) > readAt } ?? messages.endIndex
        } else {
            // Never read: all of it is new only when all of it is here.
            guard !hasOlder else { return nil }
            from = 0
        }
        while from < messages.count {
            let message = messages[from]
            if message.senderId != me {
                if let openedAt, let sent = Timestamp.parse(message.createdAt), sent > openedAt { return nil }
                return message.id
            }
            from += 1
        }
        return nil
    }

    /// How many messages from others there are from `id` on (the live divider's count).
    public static func count(from id: String, in messages: [Message], me: String) -> Int {
        guard let index = messages.lastIndex(where: { $0.id == id }) else { return 0 }
        return messages[index...].filter { $0.senderId != me }.count
    }
}

/// Where the list was left in a channel: the message at the top of the screen and how far it was
/// scrolled past, so coming back opens there; none when it was at the newest.
public struct ScrollSpot: Equatable, Sendable {
    public let messageId: String
    /// Points of that message above the top of the list.
    public let offset: Double

    public init(messageId: String, offset: Double) {
        self.messageId = messageId
        self.offset = offset
    }
}
