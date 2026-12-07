import Foundation
import FluxProtocol

/// What a notification says of a message, as the desktop's notifications say it
/// (src/stores/chat/polls.ts `notificationText`, src/lib/stickers.ts `stickerLabel`): the text
/// without its marks, each spoiler only named; a poll as "Poll: <question>"; a sticker as
/// "Sticker". On the phone a reply says only what it adds (its quote is the message it answers),
/// and files sent alone say what they are.
public enum NotificationText {
    /// "maya in general": who, and where.
    public static func title(author: String, place: String) -> String {
        "\(author) in \(place)"
    }

    /// When the message itself can't be had (offline, or signed out): where, if known.
    public static func fallback(place: String?) -> String {
        place.map { "New message in \($0)" } ?? "New message"
    }

    public static func body(of message: Message, memberNames: Set<String> = []) -> String {
        let own = Replies.parse(message.content, memberNames: memberNames).body
        if Stickers.id(of: own) != nil { return "Sticker" }
        let text = Markdown.plainText(own).trimmingCharacters(in: .whitespacesAndNewlines)
        if message.poll != nil { return "Poll: \(text)" }
        if !text.isEmpty { return text }
        let files = message.attachments.isEmpty ? (message.forward?.attachments.map(\.attachment) ?? []) : message.attachments
        return sent(files)
    }

    /// "Sent a photo", "Sent 3 videos", "Sent 2 files" (any mix).
    static func sent(_ files: [Attachment]) -> String {
        guard !files.isEmpty else { return "New message" }
        let kind: (one: String, many: String)
        if files.allSatisfy({ $0.contentType.hasPrefix("image/") }) {
            kind = ("a photo", "photos")
        } else if files.allSatisfy({ $0.contentType.hasPrefix("video/") }) {
            kind = ("a video", "videos")
        } else {
            kind = ("a file", "files")
        }
        return files.count == 1 ? "Sent \(kind.one)" : "Sent \(files.count) \(kind.many)"
    }
}
