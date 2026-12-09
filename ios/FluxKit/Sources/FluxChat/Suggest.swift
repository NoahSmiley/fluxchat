import Foundation
import FluxProtocol

/// What the composer offers while an @name or :emoji is being typed, by the desktop's rules
/// (src/components/chat/autocomplete.ts and Composer.tsx).
public enum Suggest {
    public enum Kind: Equatable, Sendable {
        case mention
        case emoji
    }

    public struct Trigger: Equatable, Sendable {
        public let kind: Kind
        public let query: String
        /// Where the "@" or ":" is.
        public let start: String.Index
    }

    /// The word being typed at the end of `text`, when it asks for suggestions: "@" and any part
    /// of a name, or ":" and at least two characters, so a colon in prose ("note: x") stays quiet.
    public static func trigger(_ text: String) -> Trigger? {
        let start = text.lastIndex(where: \.isWhitespace).map(text.index(after:)) ?? text.startIndex
        let word = text[start...]
        guard let first = word.first else { return nil }
        let rest = word.dropFirst()
        if first == "@", rest.allSatisfy(isNameCharacter) {
            return Trigger(kind: .mention, query: String(rest), start: start)
        }
        if first == ":", rest.count >= 2, rest.allSatisfy({ isNameCharacter($0) || $0 == "+" }) {
            return Trigger(kind: .emoji, query: String(rest), start: start)
        }
        return nil
    }

    /// `text` with the word being typed replaced by `value` and a space.
    public static func complete(_ text: String, _ trigger: Trigger, with value: String) -> String {
        String(text[..<trigger.start]) + value + " "
    }

    /// Members whose username or nickname holds the query, those it starts first, at most eight
    /// (a nickname finds them as Discord's do; the mention itself names the username).
    public static func people(_ query: String, among members: [Member], limit: Int = 8) -> [Member] {
        let q = query.lowercased()
        let names = { (m: Member) in [m.username.lowercased()] + (m.nickname.map { [$0.lowercased()] } ?? []) }
        let sorted = members.sorted { $0.username.lowercased() < $1.username.lowercased() }
        let starting = sorted.filter { names($0).contains { $0.hasPrefix(q) } }
        let containing = sorted.filter { m in !names(m).contains { $0.hasPrefix(q) } && names(m).contains { $0.contains(q) } }
        return Array((starting + containing).prefix(limit))
    }

    /// @everyone and @here, with what each reaches, when the query starts them.
    public static func special(_ query: String) -> [(name: String, hint: String)] {
        let q = query.lowercased()
        return [("everyone", "Everyone in the server"), ("here", "Everyone online")].filter { $0.0.hasPrefix(q) }
    }

    static func isNameCharacter(_ c: Character) -> Bool {
        c.isASCII && (c.isLetter || c.isNumber || c == "_" || c == "-")
    }
}

/// The standard emoji, from the data the desktop's picker uses (@emoji-mart/data, set 15),
/// cut down by ios/scripts/emoji-data.mjs to names, characters, keywords and categories.
public struct EmojiCatalog: Decodable, Sendable {
    public struct Category: Decodable, Sendable, Identifiable {
        public let id: String
        public let name: String
        public let emojis: [String]

        public init(id: String, name: String, emojis: [String]) {
            self.id = id
            self.name = name
            self.emojis = emojis
        }
    }

    /// `["grinning", "Grinning Face", "😀", ["smile", ...]]` in the file.
    public struct Entry: Decodable, Sendable {
        public let id: String
        public let name: String
        public let native: String
        public let keywords: [String]

        public init(from decoder: Decoder) throws {
            var c = try decoder.unkeyedContainer()
            id = try c.decode(String.self)
            name = try c.decode(String.self)
            native = try c.decode(String.self)
            keywords = try c.decode([String].self)
        }

        public init(id: String, name: String, native: String, keywords: [String]) {
            self.id = id
            self.name = name
            self.native = native
            self.keywords = keywords
        }
    }

    public let categories: [Category]
    /// In the data's own order, which settles ties in a search as on the desktop.
    public let entries: [Entry]
    private let byId: [String: Entry]

    public init(categories: [Category], entries: [Entry]) {
        self.categories = categories
        self.entries = entries
        byId = Dictionary(entries.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }

    private enum CodingKeys: String, CodingKey { case categories, emojis }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(categories: try c.decode([Category].self, forKey: .categories), entries: try c.decode([Entry].self, forKey: .emojis))
    }

    public func entry(_ id: String) -> Entry? { byId[id] }

    /// One emoji found: a standard one's character, or a community emoji by name.
    public enum Found: Equatable, Sendable {
        case standard(id: String, name: String, native: String)
        case custom(CustomEmoji)

        /// What is sent or reacted with.
        public var value: String {
            switch self {
            case .standard(_, _, let native): native
            case .custom(let emoji): ":\(emoji.name):"
            }
        }
    }

    /// The emoji for a search, ranked as the desktop's picker ranks them: an exact name, the
    /// community's whose names start with it, standard ids that do, then names that hold it, and
    /// last keywords that start with it.
    public func search(_ query: String, custom: [CustomEmoji], limit: Int? = nil) -> [Found] {
        var q = query.trimmingCharacters(in: .whitespaces).lowercased()
        if q.hasPrefix(":") { q.removeFirst() }
        if q.hasSuffix(":") { q.removeLast() }
        guard !q.isEmpty else { return [] }
        var scored: [(Int, Int, Found)] = []
        for emoji in custom {
            let name = emoji.name.lowercased()
            let score = name == q ? 0 : name.hasPrefix(q) ? 1 : name.contains(q) ? 3 : -1
            if score >= 0 { scored.append((score, scored.count, .custom(emoji))) }
        }
        for entry in entries {
            let id = entry.id
            let name = entry.name.lowercased()
            let score = id == q ? 0
                : id.hasPrefix(q) ? 2
                : id.contains(q) || name.contains(q) ? 4
                : entry.keywords.contains(where: { $0.hasPrefix(q) }) ? 5 : -1
            if score >= 0 { scored.append((score, scored.count, .standard(id: id, name: entry.name, native: entry.native))) }
        }
        let ranked = scored.sorted { ($0.0, $0.1) < ($1.0, $1.1) }.map(\.2)
        return limit.map { Array(ranked.prefix($0)) } ?? ranked
    }
}
