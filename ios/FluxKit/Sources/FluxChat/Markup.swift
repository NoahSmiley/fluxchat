import Foundation

/// A message's text as the apps draw it. The desktop's rules (src/components/chat/renderMessage.ts,
/// src/lib/links.ts, src/lib/emoji.ts) and the Discord syntax people type: **bold**, *italic* or
/// _italic_, __underline__, ~~strikethrough~~, ||spoilers||, `code`, fenced code, > and >>> quotes,
/// # headers, -# subtext, - and 1. lists, [masked](https://links), and a backslash to write any of
/// these as it is. Messages are plain text on the wire, so every client reads the same source.
public enum Markup {
    public indirect enum Inline: Equatable, Sendable {
        case text(String)
        case bold([Inline])
        case italic([Inline])
        case underline([Inline])
        case strike([Inline])
        case spoiler([Inline])
        case code(String)
        /// A link: its text (the address itself unless masked) and where it goes.
        case link([Inline], url: String)
        /// @name of a member, or @everyone / @here.
        case mention(String)
        /// :name: of one of the community's emoji.
        case customEmoji(String)
    }

    public indirect enum Block: Equatable, Sendable {
        case paragraph([Inline])
        case heading(level: Int, [Inline])
        /// `-# small print`
        case subtext([Inline])
        case quote([Block])
        /// Items in order; each item's blocks, and how deep it is indented.
        case list(ordered: Bool, start: Int, items: [ListItem])
        case code(language: String, text: String)
    }

    public struct ListItem: Equatable, Sendable {
        public let depth: Int
        public let blocks: [Inline]
    }

    /// What decides how a few things read: who the members are (only their @names, and @everyone
    /// and @here, are mentions) and which :names: are the community's emoji.
    public struct Context: Sendable, Hashable {
        public var memberNames: Set<String>
        public var customEmoji: Set<String>

        public init(memberNames: Set<String> = [], customEmoji: Set<String> = []) {
            self.memberNames = memberNames
            self.customEmoji = customEmoji
        }
    }

    // MARK: Blocks

    public static func blocks(_ body: String, _ context: Context = Context()) -> [Block] {
        var blocks: [Block] = []
        var rest = Substring(body)
        // Fenced code first, as the desktop does: nothing inside a fence is read as anything else.
        while let open = rest.range(of: "```") {
            guard let close = rest[open.upperBound...].range(of: "```") else { break }
            let before = rest[..<open.lowerBound]
            blocks += textBlocks(String(before.hasSuffix("\n") ? before.dropLast() : before), context)
            var inner = rest[open.upperBound..<close.lowerBound]
            // The word after the fence names the language only when a new line follows it
            // (```swift\n...); ```word``` is code that says "word".
            var language = ""
            let word = inner.prefix { $0.isLetter || $0.isNumber || "_+-".contains($0) }
            if !word.isEmpty, inner.dropFirst(word.count).first == "\n" {
                language = String(word)
                inner = inner.dropFirst(word.count)
            }
            if inner.first == "\n" { inner = inner.dropFirst() }
            if inner.last == "\n" { inner = inner.dropLast() }
            blocks.append(.code(language: language, text: String(inner)))
            rest = rest[close.upperBound...]
            if rest.first == "\n" { rest = rest.dropFirst() }
        }
        blocks += textBlocks(String(rest), context)
        return blocks
    }

    private static func textBlocks(_ text: String, _ context: Context) -> [Block] {
        guard !text.isEmpty else { return [] }
        var blocks: [Block] = []
        var paragraph: [String] = []
        var quote: [String] = []
        var list: (ordered: Bool, start: Int, items: [ListItem])?

        func flushParagraph() {
            guard !paragraph.isEmpty else { return }
            // Blank lines at a paragraph's ends are spacing the blocks around it already give.
            let joined = paragraph.joined(separator: "\n").trimmingCharacters(in: .newlines)
            if !joined.isEmpty { blocks.append(.paragraph(inlines(joined, context))) }
            paragraph = []
        }
        func flushQuote() {
            guard !quote.isEmpty else { return }
            blocks.append(.quote(textBlocks(quote.joined(separator: "\n"), context)))
            quote = []
        }
        func flushList() {
            guard let open = list else { return }
            blocks.append(.list(ordered: open.ordered, start: open.start, items: open.items))
            list = nil
        }
        func flushAll() {
            flushParagraph()
            flushQuote()
            flushList()
        }

        let lines = text.components(separatedBy: "\n")
        var index = 0
        while index < lines.count {
            let line = lines[index]
            if line.hasPrefix(">>> ") || line == ">>>" {
                // The rest of the message is the quote.
                flushAll()
                let first = line == ">>>" ? "" : String(line.dropFirst(4))
                blocks.append(.quote(textBlocks(([first] + lines[(index + 1)...]).joined(separator: "\n"), context)))
                return blocks
            }
            if line.hasPrefix("> ") || line == ">" {
                flushParagraph()
                flushList()
                quote.append(line == ">" ? "" : String(line.dropFirst(2)))
                index += 1
                continue
            }
            flushQuote()
            if let (level, rest) = heading(line) {
                flushParagraph()
                flushList()
                blocks.append(.heading(level: level, inlines(rest, context)))
            } else if line.hasPrefix("-# "), line.count > 3 {
                flushParagraph()
                flushList()
                blocks.append(.subtext(inlines(String(line.dropFirst(3)), context)))
            } else if let item = listItem(line) {
                flushParagraph()
                if list == nil || list?.ordered != item.ordered && item.depth == 0 {
                    flushList()
                    list = (item.ordered, item.number, [])
                }
                list?.items.append(ListItem(depth: item.depth, blocks: inlines(item.text, context)))
            } else {
                flushList()
                paragraph.append(line)
            }
            index += 1
        }
        flushAll()
        return blocks
    }

    /// `# `, `## ` or `### ` at the start of a line, with something after it.
    private static func heading(_ line: String) -> (Int, String)? {
        for level in 1...3 {
            let marker = String(repeating: "#", count: level) + " "
            if line.hasPrefix(marker) {
                let rest = line.dropFirst(marker.count)
                return rest.trimmingCharacters(in: .whitespaces).isEmpty ? nil : (level, String(rest))
            }
        }
        return nil
    }

    /// `- item`, `* item` or `1. item`, indented by two spaces a level.
    private static func listItem(_ line: String) -> (ordered: Bool, number: Int, depth: Int, text: String)? {
        let spaces = line.prefix { $0 == " " }.count
        let rest = line.dropFirst(spaces)
        let depth = min(spaces / 2, 4)
        if rest.hasPrefix("- ") || rest.hasPrefix("* ") {
            let text = rest.dropFirst(2)
            return text.trimmingCharacters(in: .whitespaces).isEmpty ? nil : (false, 1, depth, String(text))
        }
        let digits = rest.prefix { $0.isASCII && $0.isNumber }
        guard !digits.isEmpty, digits.count <= 9, rest.dropFirst(digits.count).hasPrefix(". ") else { return nil }
        let text = rest.dropFirst(digits.count + 2)
        return text.trimmingCharacters(in: .whitespaces).isEmpty ? nil : (true, Int(digits) ?? 1, depth, String(text))
    }

    // MARK: Inline

    public static func inlines(_ text: String, _ context: Context = Context()) -> [Inline] {
        var parser = InlineParser(Array(text), context)
        return parser.parse(0, text.count)
    }

    /// Characters a backslash makes literal.
    static let escapable: Set<Character> = ["\\", "*", "_", "~", "|", "`", ">", "#", "-", "[", "]", "(", ")", ":", "@", "<"]

    private struct InlineParser {
        let chars: [Character]
        let context: Context

        init(_ chars: [Character], _ context: Context) {
            self.chars = chars
            self.context = context
        }

        mutating func parse(_ start: Int, _ end: Int) -> [Inline] {
            var out: [Inline] = []
            var buffer = ""
            func flush() {
                if !buffer.isEmpty {
                    out.append(.text(buffer))
                    buffer = ""
                }
            }
            var i = start
            scanning: while i < end {
                let c = chars[i]
                if c == "\\", i + 1 < end, Markup.escapable.contains(chars[i + 1]) {
                    buffer.append(chars[i + 1])
                    i += 2
                    continue
                }
                if c == "`", let close = codeClose(i, end) {
                    flush()
                    out.append(.code(String(chars[(i + close.width)..<close.at])))
                    i = close.at + close.width
                    continue
                }
                if c == "<", let link = link(at: i + 1, end), link.end < end, chars[link.end] == ">" {
                    // `<https://...>`: a link without an embed; the brackets aren't shown.
                    flush()
                    out.append(.link([.text(link.url)], url: link.url))
                    i = link.end + 1
                    continue
                }
                if c == "h", let link = link(at: i, end) {
                    flush()
                    out.append(.link([.text(link.url)], url: link.url))
                    i = link.end
                    continue
                }
                if c == "[", let masked = maskedLink(i, end) {
                    flush()
                    out.append(.link(parse(i + 1, masked.textEnd), url: masked.url))
                    i = masked.end
                    continue
                }
                if c == "@", let name = mention(i, end) {
                    flush()
                    out.append(.mention(name))
                    i += 1 + name.count
                    continue
                }
                if c == ":", let name = customEmoji(i, end) {
                    flush()
                    out.append(.customEmoji(name))
                    i += name.count + 2
                    continue
                }
                for delimiter in ["***", "**", "__", "~~", "||", "*", "_"] where starts(delimiter, i, end) {
                    if let close = emphasisClose(delimiter, i + delimiter.count, end) {
                        flush()
                        let inner = parse(i + delimiter.count, close)
                        out.append(wrap(delimiter, inner))
                        i = close + delimiter.count
                        continue scanning
                    }
                }
                buffer.append(c)
                i += 1
            }
            flush()
            return out
        }

        func wrap(_ delimiter: String, _ inner: [Inline]) -> Inline {
            switch delimiter {
            case "***": .bold([.italic(inner)])
            case "**": .bold(inner)
            case "__": .underline(inner)
            case "~~": .strike(inner)
            case "||": .spoiler(inner)
            default: .italic(inner)
            }
        }

        func starts(_ string: String, _ at: Int, _ end: Int) -> Bool {
            let needle = Array(string)
            guard at + needle.count <= end else { return false }
            return chars[at..<(at + needle.count)].elementsEqual(needle)
        }

        func isWordCharacter(_ index: Int) -> Bool {
            guard index >= 0, index < chars.count else { return false }
            return chars[index].isLetter || chars[index].isNumber || chars[index] == "_"
        }

        /// Where an emphasis opened at `from` closes: the same delimiter, after something that isn't
        /// a space, skipping escapes, code spans and longer runs of the same character. An
        /// underscore only opens and closes at word edges, so snake_case stays as it is.
        func emphasisClose(_ delimiter: String, _ from: Int, _ end: Int) -> Int? {
            let width = delimiter.count
            guard from < end, !chars[from].isWhitespace else { return nil }
            if delimiter.first == "_", isWordCharacter(from - width - 1) { return nil }
            var i = from
            while i < end {
                let c = chars[i]
                if c == "\\" {
                    i += 2
                    continue
                }
                if c == "`", let close = codeClose(i, end) {
                    i = close.at + close.width
                    continue
                }
                if starts(delimiter, i, end), i > from, !chars[i - 1].isWhitespace {
                    let run = runLength(of: c, at: i, end)
                    let closes: Bool
                    if delimiter.count == 1 {
                        // A single * or _ closes only where it isn't part of a ** or __.
                        closes = run == 1 || run == 3
                    } else {
                        closes = run >= width
                    }
                    if closes, delimiter.first != "_" || !isWordCharacter(i + width) {
                        return i
                    }
                    i += run
                    continue
                }
                if delimiter.count == 1, c == delimiter.first {
                    // A double run inside a single one opens its own emphasis: step over it.
                    let run = runLength(of: c, at: i, end)
                    if run >= 2, let inner = emphasisClose(String(repeating: c, count: 2), i + 2, end) {
                        i = inner + 2
                        continue
                    }
                    i += run
                    continue
                }
                i += 1
            }
            return nil
        }

        func runLength(of c: Character, at i: Int, _ end: Int) -> Int {
            var j = i
            while j < end, chars[j] == c { j += 1 }
            return j - i
        }

        /// A code span: a run of backticks, closed by a run of the same length.
        func codeClose(_ at: Int, _ end: Int) -> (at: Int, width: Int)? {
            let width = runLength(of: "`", at: at, end)
            guard width <= 2 else { return nil }
            var i = at + width
            while i < end {
                if chars[i] == "`" {
                    let run = runLength(of: "`", at: i, end)
                    if run == width, i > at + width { return (i, width) }
                    i += run
                    continue
                }
                i += 1
            }
            return nil
        }

        /// An http(s) link starting at `at`, as src/lib/links.ts finds them: to whitespace or an
        /// angle bracket, without trailing punctuation or brackets it didn't open.
        func link(at: Int, _ end: Int) -> (url: String, end: Int)? {
            guard starts("http://", at, end) || starts("https://", at, end) else { return nil }
            var stop = at
            while stop < end, !chars[stop].isWhitespace, chars[stop] != "<", chars[stop] != ">" { stop += 1 }
            let url = Links.trim(String(chars[at..<stop]))
            guard Links.parses(url) else { return nil }
            return (url, at + url.count)
        }

        /// `[text](https://address)`.
        func maskedLink(_ at: Int, _ end: Int) -> (textEnd: Int, url: String, end: Int)? {
            var depth = 0
            var i = at
            while i < end {
                if chars[i] == "\\" {
                    i += 2
                    continue
                }
                if chars[i] == "[" { depth += 1 }
                if chars[i] == "]" {
                    depth -= 1
                    if depth == 0 { break }
                }
                i += 1
            }
            guard i < end, i > at + 1, i + 1 < end, chars[i + 1] == "(" else { return nil }
            let textEnd = i
            var close = i + 2
            while close < end, chars[close] != ")", !chars[close].isWhitespace { close += 1 }
            guard close < end, chars[close] == ")" else { return nil }
            let url = String(chars[(textEnd + 2)..<close])
            guard url.hasPrefix("http://") || url.hasPrefix("https://"), Links.parses(url) else { return nil }
            return (textEnd, url, close + 1)
        }

        /// @name of a member, @everyone or @here, not glued to a word before it.
        func mention(_ at: Int, _ end: Int) -> String? {
            if at > 0, Mentions.isNameCharacter(chars[at - 1]) { return nil }
            // Names are ASCII letters, digits, _ and -, as the desktop matches them.
            var j = at + 1
            while j < end, chars[j].isASCII, chars[j].isLetter || chars[j].isNumber || chars[j] == "_" || chars[j] == "-" { j += 1 }
            guard j > at + 1 else { return nil }
            let name = String(chars[(at + 1)..<j])
            if name == "everyone" || name == "here" || context.memberNames.contains(name) { return name }
            return nil
        }

        /// :name: of one of the community's emoji.
        func customEmoji(_ at: Int, _ end: Int) -> String? {
            var j = at + 1
            while j < end, chars[j].isASCII, chars[j].isLetter || chars[j].isNumber || chars[j] == "_" { j += 1 }
            guard j > at + 1, j < end, chars[j] == ":" else { return nil }
            let name = String(chars[(at + 1)..<j])
            return context.customEmoji.contains(name) ? name : nil
        }
    }
}

/// Links in message text, by the desktop's and the server's rules (src/lib/links.ts).
public enum Links {
    static let trailing: Set<Character> = [".", ",", ":", ";", "!", "?", "\"", "'", "*", "_", "~"]

    /// Drops trailing punctuation and closing brackets opened outside the link.
    static func trim(_ raw: String) -> String {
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
