import Foundation
import FluxProtocol

/// Replies and the threads they could be (threads/nudge.ts). A reply carries a quote of the
/// original's first line, not its id, so the message it answers is found by that quote: what a
/// tap on the quote jumps to, and what counts toward "Continue in a thread".
public enum Nudges {
    /// Replies to one message that make it offer "Continue in a thread"...
    public static let replies = 3
    /// ...when they all came within this long.
    public static let window: TimeInterval = 60 * 60

    /// The message a reply quotes: the latest before `index` by the quote's author (when known)
    /// whose text holds the quote's start.
    public static func replyTarget(
        in messages: [Message], before index: Int, reply: ReplyQuote, authorId: String?, texts: inout [String: String]
    ) -> Message? {
        // Quotes defuse mentions with a word joiner and may end cut short; the original has neither.
        let start = String(reply.text.replacingOccurrences(of: "\u{2060}", with: "")
            .replacingOccurrences(of: "…$", with: "", options: .regularExpression).prefix(40))
        var i = min(index, messages.count) - 1
        while i >= 0 {
            let candidate = messages[i]
            i -= 1
            if let authorId, candidate.senderId != authorId { continue }
            let text = texts[candidate.id] ?? Replies.snippet(of: candidate.content, max: .max)
            texts[candidate.id] = text
            if text.contains(start) { return candidate }
        }
        return nil
    }

    public static func replyTarget(in messages: [Message], before index: Int, reply: ReplyQuote, authorId: String?) -> Message? {
        var texts: [String: String] = [:]
        return replyTarget(in: messages, before: index, reply: reply, authorId: authorId, texts: &texts)
    }

    /// The channel messages that should offer "Continue in a thread": each one that, within the
    /// last hour, took at least three replies in the channel and has no thread yet.
    public static func nudged(
        _ messages: [Message], replyOf: (Message) -> ReplyQuote?, userIdOf: (String) -> String?, now: Date = Date()
    ) -> Set<String> {
        let since = now.addingTimeInterval(-window)
        var counts: [String: Int] = [:]
        var texts: [String: String] = [:]
        var i = messages.count - 1
        while i >= 0, (Timestamp.parse(messages[i].createdAt) ?? .distantPast) >= since {
            defer { i -= 1 }
            guard let reply = replyOf(messages[i]) else { continue }
            if let target = replyTarget(in: messages, before: i, reply: reply, authorId: userIdOf(reply.author), texts: &texts),
               target.thread == nil {
                counts[target.id, default: 0] += 1
            }
        }
        return Set(counts.filter { $0.value >= replies }.keys)
    }
}
