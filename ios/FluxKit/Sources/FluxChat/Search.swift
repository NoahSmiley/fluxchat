import Foundation
import FluxProtocol

/// The search's filters, as the desktop's search field holds them as tags (SearchBar.tsx): from a
/// person, mentioning one, in a channel, having a kind of attachment, and before, on or after a
/// day. Each keeps the name its tag shows beside the id the server takes.
public struct SearchFilters: Equatable, Sendable {
    /// A person a filter names. Its tag names them by username, as the desktop's does (`tagValue`),
    /// whatever the server calls them: a nickname only finds them.
    public struct Person: Equatable, Sendable {
        public let userId: String
        public let username: String

        public init(userId: String, username: String) {
            self.userId = userId
            self.username = username
        }

        public init(_ member: Member) {
            self.init(userId: member.userId, username: member.username)
        }
    }

    public struct Place: Equatable, Sendable {
        public let id: String
        public let name: String

        public init(id: String, name: String) {
            self.id = id
            self.name = name
        }
    }

    public enum Key: String, CaseIterable, Sendable {
        case from, mentions, `in`, has, before, on, after

        /// The desktop's menu of filters to add (SearchFilterDropdown.tsx FILTER_OPTIONS).
        public var label: String {
            switch self {
            case .from: "From a person"
            case .mentions: "Mentions a person"
            case .in: "In a channel"
            case .has: "Has a link, image or file"
            case .before: "Before a date"
            case .on: "On a date"
            case .after: "After a date"
            }
        }

        /// The tag's own short name ("from", "in"), as typed.
        public var keyword: String { rawValue }

        public var isDate: Bool { self == .before || self == .on || self == .after }
    }

    /// What `has:` takes, with its label: the desktop's HAS_OPTIONS.
    public static let kinds: [(value: String, label: String)] = [
        ("link", "Link"), ("image", "Image"), ("video", "Video"), ("sound", "Sound"), ("file", "File"),
    ]

    public var from: Person?
    public var mentions: Person?
    public var place: Place?
    public var has: String?
    public var before: String?
    public var on: String?
    public var after: String?

    public init(from: Person? = nil, mentions: Person? = nil, place: Place? = nil, has: String? = nil,
                before: String? = nil, on: String? = nil, after: String? = nil) {
        self.from = from
        self.mentions = mentions
        self.place = place
        self.has = has
        self.before = before
        self.on = on
        self.after = after
    }

    public var isEmpty: Bool { tags.isEmpty }

    /// The filters set, in the desktop's tag order, each as it shows: "from: maya", a person by
    /// their username.
    public var tags: [(key: Key, value: String)] {
        let values: [(Key, String?)] = [
            (.from, from?.username), (.in, place?.name), (.has, has), (.mentions, mentions?.username),
            (.before, before), (.on, on), (.after, after),
        ]
        return values.compactMap { key, value in value.map { (key, $0) } }
    }

    /// The filters not set yet, in the menu's order.
    public var unused: [Key] {
        let set = Set(tags.map(\.key))
        return [.from, .mentions, .in, .has, .before, .on, .after].filter { !set.contains($0) }
    }

    public mutating func remove(_ key: Key) {
        switch key {
        case .from: from = nil
        case .mentions: mentions = nil
        case .in: place = nil
        case .has: has = nil
        case .before: before = nil
        case .on: on = nil
        case .after: after = nil
        }
    }

    public mutating func setDate(_ key: Key, _ day: String) {
        switch key {
        case .before: before = day
        case .on: on = day
        case .after: after = day
        default: break
        }
    }

    /// The server's query for `text` with these filters.
    public func query(_ text: String) -> MessageSearch {
        MessageSearch(text: text, senderId: from?.userId, channelId: place?.id, has: has,
                      mentionsUsername: mentions?.username, before: before, on: on, after: after)
    }

    /// "from maya, in general, has image": what the results are for.
    public var summary: [String] {
        tags.map { "\($0.key.keyword) \($0.value)" }
    }
}

public enum SearchText {
    /// A trailing `keyword:value` being typed ("from:ali"): the filter and what is typed after it.
    public static func trigger(_ text: String) -> (key: SearchFilters.Key, partial: String)? {
        guard let match = text.firstMatch(of: /(?i)(from|in|has|mentions|before|on|after):(\S*)$/) else { return nil }
        // At the start or after a space: "nofrom:" isn't one.
        let start = match.range.lowerBound
        if start > text.startIndex, !text[text.index(before: start)].isWhitespace { return nil }
        guard let key = SearchFilters.Key(rawValue: match.output.1.lowercased()) else { return nil }
        return (key, String(match.output.2))
    }

    /// The text with a trailing `keyword:partial` taken off, once the filter is chosen.
    public static func dropTrigger(_ text: String) -> String {
        guard let trigger = trigger(text) else { return text }
        let suffix = "\(trigger.key.keyword):\(trigger.partial)"
        return String(text.dropLast(suffix.count)).trimmingCharacters(in: .whitespaces)
    }

    /// A bare name (or @name) of a member: the desktop then shows that person's messages and the
    /// ones mentioning them (`searchUserActivity`). Usernames only, any case.
    public static func member(named text: String, among members: [Member]) -> Member? {
        var name = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.hasPrefix("@") { name.removeFirst() }
        guard !name.isEmpty, !name.contains(" ") else { return nil }
        return members.first { $0.username.lowercased() == name.lowercased() }
    }

    /// Members whose username or nickname holds `partial`, by name, at most `limit` (eight: the
    /// suggestions as a filter is typed).
    public static func members(matching partial: String, among members: [Member], limit: Int = 8) -> [Member] {
        let q = partial.lowercased()
        return members
            .filter { q.isEmpty || $0.username.lowercased().contains(q) || ($0.nickname?.lowercased().contains(q) ?? false) }
            .sorted { $0.displayName.lowercased() < $1.displayName.lowercased() }
            .prefix(limit)
            .map { $0 }
    }

    /// A day as the filters write it: "2026-12-09", in the reader's calendar.
    public static func day(_ date: Date, calendar: Calendar = .current) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    /// The other way: a filter's day as a date, at its start.
    public static func date(_ day: String, calendar: Calendar = .current) -> Date? {
        let parts = day.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
    }

    /// Two searches' results as one (a person's activity: what they sent and what mentions
    /// them), newest first, each message once.
    public static func merged(_ lists: [[Message]]) -> [Message] {
        var seen = Set<String>()
        return lists.joined()
            .filter { seen.insert($0.id).inserted }
            .sorted { $0.createdAt > $1.createdAt }
    }
}

/// The words search results mark (searchHighlight.ts): the server's full-text search splits text
/// into words at anything but letters and digits, ignores case and accents, and matches each word
/// of the query as the start of a word.
public enum SearchTerms {
    /// The query's words as the server searches for them. A one-letter piece of a longer query
    /// ("don't" is "don" and "t") would mark nearly every word, so it is left out.
    public static func terms(_ query: String) -> [String] {
        let folded = fold(query)
        let words = Self.words(in: folded).map { String(folded[$0]) }
        let kept = words.count > 1 ? words.filter { $0.count > 1 } : words
        var seen = Set<String>()
        return kept.filter { seen.insert($0).inserted }
    }

    /// The ranges of `text`'s words that start with one of `terms`.
    public static func matches(in text: String, terms: [String]) -> [Range<String.Index>] {
        guard !terms.isEmpty else { return [] }
        return words(in: text).filter { range in
            let word = fold(String(text[range]))
            return terms.contains { word.hasPrefix($0) }
        }
    }

    /// Case and accents aside, as the server's tokenizer compares.
    static func fold(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil).lowercased()
    }

    /// Runs of letters and digits.
    static func words(in text: String) -> [Range<String.Index>] {
        var ranges: [Range<String.Index>] = []
        var start: String.Index?
        var index = text.startIndex
        while index < text.endIndex {
            let isWord = text[index].isLetter || text[index].isNumber
            if isWord, start == nil { start = index }
            if !isWord, let open = start {
                ranges.append(open..<index)
                start = nil
            }
            index = text.index(after: index)
        }
        if let open = start { ranges.append(open..<text.endIndex) }
        return ranges
    }
}
