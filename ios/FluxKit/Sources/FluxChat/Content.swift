import Foundation

/// The text inside formatting, as the desktop draws it (lib/emoji.ts renderMessageContent): web
/// links (a `<url>` shown without its brackets), @mentions of members and @everyone/@here, and
/// the community's :emoji:, around plain text.
public enum Content {
    public enum Run: Equatable, Sendable {
        case text(String)
        case link(String)
        /// The name, without "@".
        case mention(String)
        case customEmoji(String)
    }

    public static func runs(_ text: String, memberNames: Set<String>, customEmoji: Set<String>) -> [Run] {
        let s = U16(text)
        var segments: [(start: Int, end: Int, run: Run)] = Links.find(text).map { link in
            link.suppressed ? (link.start - 1, link.end + 1, .link(link.url)) : (link.start, link.end, .link(link.url))
        }
        // /@([a-zA-Z0-9_-]+)/g, wherever it is.
        var i = 0
        while i < s.count {
            guard s.u[i] == 0x40 else {
                i += 1
                continue
            }
            var j = i + 1
            while Chars.isNameChar(s[j], dash: true) { j += 1 }
            if j > i + 1 {
                let name = s.text(i + 1, j)
                if name == "everyone" || name == "here" || memberNames.contains(name) {
                    segments.append((i, j, .mention(name)))
                }
                i = j
            } else {
                i += 1
            }
        }
        let ordered = segments.enumerated().sorted { ($0.element.start, $0.offset) < ($1.element.start, $1.offset) }.map(\.element)
        var runs: [Run] = []
        var position = 0
        for segment in ordered where segment.start >= position {
            runs += plain(s.text(position, segment.start), customEmoji: customEmoji)
            runs.append(segment.run)
            position = segment.end
        }
        return runs + plain(s.text(position), customEmoji: customEmoji)
    }

    /// Text with the community's ":name:" emoji picked out.
    static func plain(_ text: String, customEmoji: Set<String>) -> [Run] {
        guard !text.isEmpty else { return [] }
        let s = U16(text)
        var runs: [Run] = []
        var position = 0
        var i = 0
        while i < s.count {
            guard s.u[i] == 0x3A else {
                i += 1
                continue
            }
            var j = i + 1
            while Chars.isNameChar(s[j], dash: false) { j += 1 }
            if j > i + 1, s[j] == 0x3A {
                let name = s.text(i + 1, j)
                if customEmoji.contains(name) {
                    if position < i { runs.append(.text(s.text(position, i))) }
                    runs.append(.customEmoji(name))
                    position = j + 1
                }
                i = j + 1
            } else {
                i = j
            }
        }
        if position < s.count { runs.append(.text(s.text(position))) }
        return runs
    }

    /// The links anyone can see without revealing a spoiler, as the server writes them. Only
    /// these keep embeds, so no embed gives a spoiler away (renderMessage.ts visibleLinks).
    public static func visibleLinks(_ blocks: [Markdown.Block]) -> Set<String> {
        var links = Set<String>()
        func walk(_ nodes: [Markdown.Inline], hidden: Bool) {
            for node in nodes {
                switch node {
                case .text(let text):
                    if !hidden { for link in Links.find(text) where !link.suppressed { links.insert(link.url) } }
                case .code:
                    break
                case .strong(let c), .em(let c), .u(let c), .s(let c):
                    walk(c, hidden: hidden)
                case .spoiler(let c):
                    walk(c, hidden: true)
                case let .link(_, source, embed, c):
                    // As the server reads it, the address may have lost trailing punctuation.
                    if !hidden, embed { links.formUnion([source, Links.trim(source)]) }
                    walk(c, hidden: hidden)
                }
            }
        }
        func walk(_ list: Markdown.List) {
            for item in list.items {
                walk(item.children, hidden: false)
                item.lists.forEach(walk)
            }
        }
        func walk(_ blocks: [Markdown.Block]) {
            for block in blocks {
                switch block {
                case .paragraph(let c), .heading(_, let c), .subtext(let c): walk(c, hidden: false)
                case .list(let list): walk(list)
                case .quote(let children): walk(children)
                case .code: break
                }
            }
        }
        walk(blocks)
        return links
    }
}

/// A sticker travels as text: a message whose text, after any reply quote, is exactly
/// `<sticker:ID>` (lib/stickers.ts).
public enum Stickers {
    public static func id(of body: String) -> String? {
        guard body.hasPrefix("<sticker:"), body.hasSuffix(">") else { return nil }
        let id = body.dropFirst("<sticker:".count).dropLast()
        guard (1...64).contains(id.count),
              id.unicodeScalars.allSatisfy({ $0.isASCII && (CharacterSet.alphanumerics.contains($0) || $0 == "-") })
        else { return nil }
        return String(id)
    }
}
