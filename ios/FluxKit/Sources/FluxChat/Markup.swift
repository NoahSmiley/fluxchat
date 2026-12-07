import Foundation

/// What a message's text is read against: the community's member names (for mentions) and its
/// emoji. The text itself is read by Markdown (the desktop's lib/markdown.ts) and Content (its
/// renderMessageContent); messages are plain text on the wire, so every client reads the same
/// source.
public enum Markup {
    public struct Context: Sendable, Hashable {
        public var memberNames: Set<String>
        public var customEmoji: Set<String>

        public init(memberNames: Set<String> = [], customEmoji: Set<String> = []) {
            self.memberNames = memberNames
            self.customEmoji = customEmoji
        }
    }
}

/// Web links in text, by the rules of src/lib/links.ts (and the server's embeds::urls).
public enum Links {
    static let trailing: Set<Character> = [".", ",", ":", ";", "!", "?", "\"", "'", "*", "_", "~"]

    /// Drops trailing punctuation and closing brackets opened outside the link.
    public static func trim(_ raw: String) -> String {
        var link = raw
        while let last = link.last {
            let trim = trailing.contains(last)
                || (last == ")" && link.filter { $0 == "(" }.count < link.filter { $0 == ")" }.count)
                || (last == "]" && link.filter { $0 == "[" }.count < link.filter { $0 == "]" }.count)
            guard trim else { break }
            link.removeLast()
        }
        return link
    }

    /// http and https links need a host.
    public static func parses(_ url: String) -> Bool {
        guard let parsed = URL(string: url), let scheme = parsed.scheme?.lowercased(),
              scheme == "http" || scheme == "https", let host = parsed.host, !host.isEmpty else { return false }
        return true
    }
}
