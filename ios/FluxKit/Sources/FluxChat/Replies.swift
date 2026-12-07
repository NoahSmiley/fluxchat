import Foundation

/// Who a message mentions, by the desktop's rule (src/lib/mention.ts): "@name" counts only when
/// not glued to other word characters, so "a@everyone" doesn't, and case doesn't matter.
public enum Mentions {
    private static let before = "(?<![a-zA-Z0-9_])"
    private static let after = "(?![a-zA-Z0-9_])"
    private static let everyone = try! NSRegularExpression(pattern: "\(before)@everyone\(after)", options: .caseInsensitive)
    private static let here = try! NSRegularExpression(pattern: "\(before)@here\(after)", options: .caseInsensitive)

    /// True if `content` mentions `username` directly or through @everyone or @here.
    public static func mentions(_ content: String, _ username: String) -> Bool {
        let range = NSRange(content.startIndex..., in: content)
        if everyone.firstMatch(in: content, range: range) != nil || here.firstMatch(in: content, range: range) != nil {
            return true
        }
        let escaped = NSRegularExpression.escapedPattern(for: username)
        guard let pattern = try? NSRegularExpression(pattern: "\(before)@\(escaped)\(after)", options: .caseInsensitive) else {
            return false
        }
        return pattern.firstMatch(in: content, range: range) != nil
    }

    /// The characters a name is made of.
    static func isNameCharacter(_ c: Character) -> Bool {
        c.isASCII && (c.isLetter || c.isNumber || c == "_")
    }
}

/// A reply's quote: replies are sent as a quote of the original's first line, then the reply,
/// "> @noah: snippet\nreply" (or "> noah: snippet" without the ping), as the desktop sends them.
public struct ReplyQuote: Equatable, Sendable {
    public let author: String
    public let text: String
    /// The reply pinged the author (the quote names them with @).
    public let ping: Bool

    public init(author: String, text: String, ping: Bool) {
        self.author = author
        self.text = text
        self.ping = ping
    }
}

public enum Replies {
    private static let line = try! NSRegularExpression(pattern: "^> (@?)([A-Za-z0-9_-]+): (.*)$")
    public static let snippetLength = 120
    /// A word joiner after "@" keeps a quoted mention from mentioning anyone again.
    static let defuse = "@\u{2060}"

    /// Splits off a reply quote. A ping names the author with @; without one, only a known member
    /// counts, so an ordinary "> name: ..." quote stays a quote.
    public static func parse(_ content: String, memberNames: Set<String> = []) -> (reply: ReplyQuote?, body: String) {
        guard let newline = content.firstIndex(of: "\n") else { return (nil, content) }
        let first = String(content[..<newline])
        guard let match = line.firstMatch(in: first, range: NSRange(first.startIndex..., in: first)),
              let at = Range(match.range(at: 1), in: first),
              let author = Range(match.range(at: 2), in: first),
              let text = Range(match.range(at: 3), in: first)
        else { return (nil, content) }
        let ping = !first[at].isEmpty
        let name = String(first[author])
        if !ping, !memberNames.contains(name) { return (nil, content) }
        // Plain text: a quote from an older app may still hold marks, or a spoiler.
        return (ReplyQuote(author: name, text: Markdown.plainText(String(first[text])), ping: ping),
                String(content[content.index(after: newline)...]))
    }

    /// A message flattened to one line of plain text and shortened, for a reply quote or a
    /// preview (renderMessage.ts snippetOf). Spoilers stay hidden; a sticker says so.
    public static func snippet(of content: String, max: Int = snippetLength) -> String {
        if Stickers.id(of: parse(content).body) != nil { return "Sticker" }
        let flat = Markdown.plainText(content)
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let units = Array(flat.utf16)
        guard units.count > max else { return flat }
        let cut = String(decoding: units[..<(max - 1)], as: UTF16.self)
        return cut.replacingOccurrences(of: "\\s+$", with: "", options: .regularExpression) + "…"
    }

    /// A snippet as the reply line carries it: escaped where it would read as formatting, so the
    /// quote shows it as it was.
    static func quotable(_ snippet: String) -> String {
        guard Markdown.plainText(snippet) != snippet else { return snippet }
        return snippet.replacingOccurrences(of: "[\\\\`*_~|\\[\\]<>#-]", with: "\\\\$0", options: .regularExpression)
    }

    /// The text sent for a reply to `original` by `author`: a one-line quote, then the reply. The
    /// quote is plain text (spoilers stay hidden), and its own mentions are defused, so replying
    /// to "@everyone ..." doesn't ping everyone again; only `ping` names the author.
    public static func compose(author: String, original: String, body: String, ping: Bool, memberNames: Set<String> = []) -> String {
        let quoted = quotable(snippet(of: parse(original, memberNames: memberNames).body))
            .replacingOccurrences(of: "@(?=[A-Za-z0-9_-])", with: defuse, options: .regularExpression)
        return "> \(ping ? "@" : "")\(author): \(quoted.isEmpty ? "Attachment" : quoted)\n\(body)"
    }

    /// Whether a message speaks to `username`: its own text mentions them, or it is a reply that
    /// pinged them. The quote's text doesn't count.
    public static func mentionsMe(_ content: String, username: String, memberNames: Set<String> = []) -> Bool {
        let (reply, body) = parse(content, memberNames: memberNames)
        if Mentions.mentions(body, username) { return true }
        return reply?.ping == true && reply?.author.lowercased() == username.lowercased()
    }
}

public enum EmojiText {
    /// True if `text` is only whitespace and 1 to 10 emoji (standard, or the community's
    /// :name:s), which then show large, as on the desktop.
    public static func isEmojiOnly(_ text: String, customEmoji: Set<String> = []) -> Bool {
        var count = 0
        var rest = ""
        let chars = Array(text)
        var i = 0
        while i < chars.count {
            if chars[i] == ":", let close = chars[(i + 1)...].firstIndex(of: ":") {
                let name = String(chars[(i + 1)..<close])
                if !name.isEmpty, name.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_") }), customEmoji.contains(name) {
                    count += 1
                    i = close + 1
                    continue
                }
            }
            if isEmoji(chars[i]) {
                count += 1
            } else if !chars[i].isWhitespace {
                rest.append(chars[i])
            }
            i += 1
        }
        return count > 0 && count <= 10 && rest.isEmpty
    }

    /// A character drawn as an emoji: one shown as a picture by default, or made one by a
    /// variation selector or keycap.
    static func isEmoji(_ c: Character) -> Bool {
        guard let first = c.unicodeScalars.first else { return false }
        if first.properties.isEmojiPresentation { return true }
        return first.properties.isEmoji && c.unicodeScalars.count > 1
            && c.unicodeScalars.contains { $0.value == 0xFE0F || $0.value == 0x20E3 || $0.properties.isEmojiModifier }
    }
}
