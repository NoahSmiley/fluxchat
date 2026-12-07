import Foundation

/// Message markup, read as the desktop reads it: a port of src/lib/markdown.ts, function for
/// function, held to cases its own parser writes (ios/scripts/markdown-cases.mjs). Discord's
/// rules, because that is what people type:
///
/// - Blocks: fenced code (```lang), quotes ("> " per line, ">>> " to the end of the message),
///   headings ("# ", "## ", "### "), subtext ("-# ") and lists ("- ", "* ", "1. "), nested by
///   indentation.
/// - Inline: code (`x`, ``x``), bold (**x**), italics (*x*, and _x_ at word boundaries, so
///   snake_case stays), underline (__x__), strikethrough (~~x~~), spoilers (||x||), masked links
///   ([text](https://...)) and backslash escapes (\*).
/// - Code is never parsed. Web links, @names and :custom: emoji are kept whole, so the marks in
///   them stay theirs. A mark that starts first wins, and its content is read on its own.
///
/// Positions are UTF-16 offsets, as in JavaScript, so both read every string the same way.
public enum Markdown {
    public indirect enum Inline: Equatable, Sendable {
        case text(String)
        case code(String)
        case strong([Inline])
        case em([Inline])
        case u([Inline])
        case s([Inline])
        case spoiler([Inline])
        /// A masked link: where it goes (normalized), the address as typed (what the server's
        /// embed rules see), and whether it embeds (not when written `[text](<url>)`).
        case link(href: String, source: String, embed: Bool, children: [Inline])
    }

    public struct List: Equatable, Sendable {
        public struct Item: Equatable, Sendable {
            public let children: [Inline]
            /// The lists indented under it.
            public let lists: [List]
        }

        public let ordered: Bool
        /// The first item's number, which the list keeps.
        public let start: Int
        public let items: [Item]
    }

    public indirect enum Block: Equatable, Sendable {
        case paragraph([Inline])
        case heading(level: Int, [Inline])
        case subtext([Inline])
        case list(List)
        case quote([Block])
        case code(lang: String, text: String)
    }

    /// What plain text shows for a spoiler, in place of what it hides.
    public static let spoilerWord = "Spoiler"
    static let maxInlineDepth = 10
    static let maxListDepth = 6

    /// Text as blocks. `isCustomEmoji`: whether ":name:" is one of the community's, kept whole.
    public static func parse(_ text: String, isCustomEmoji: @escaping (String) -> Bool = { _ in false }) -> [Block] {
        Parser(isCustomEmoji: isCustomEmoji).blocks(U16(text), quotes: true)
    }

    /// A message as plain text, for notifications, reply quotes and previews: the marks gone, a
    /// masked link as its text, each spoiler as "Spoiler". Lines stay lines; list items keep their
    /// bullet or number.
    public static func plainText(_ content: String) -> String {
        blocksText(parse(content))
    }

    // MARK: Plain text

    /// Inline nodes as text. `reveal`: a spoiler's own text, not "Spoiler".
    public static func inlineText(_ nodes: [Inline], reveal: Bool = false) -> String {
        nodes.map { node in
            switch node {
            case .text(let text), .code(let text): text
            case .spoiler(let children): reveal ? inlineText(children, reveal: true) : spoilerWord
            case .strong(let children), .em(let children), .u(let children), .s(let children),
                 .link(_, _, _, let children):
                inlineText(children, reveal: reveal)
            }
        }.joined()
    }

    static func listText(_ list: List, indent: String) -> String {
        list.items.enumerated().map { n, item in
            ([indent + (list.ordered ? "\(list.start + n)." : "-") + " " + inlineText(item.children)]
                + item.lists.map { listText($0, indent: indent + "  ") }).joined(separator: "\n")
        }.joined(separator: "\n")
    }

    static func blocksText(_ blocks: [Block]) -> String {
        blocks.map { block in
            switch block {
            case .code(_, let text): text
            case .quote(let children): blocksText(children)
            case .list(let list): listText(list, indent: "")
            case .paragraph(let children), .heading(_, let children), .subtext(let children): inlineText(children)
            }
        }.joined(separator: "\n")
    }
}

// MARK: - Text as UTF-16, as JavaScript sees it

struct U16 {
    let u: [UInt16]

    init(_ string: String) { u = Array(string.utf16) }
    init(_ units: ArraySlice<UInt16>) { u = Array(units) }
    init(units: [UInt16]) { u = units }

    var count: Int { u.count }
    var string: String { String(decoding: u, as: UTF16.self) }
    var isEmpty: Bool { u.isEmpty }

    /// The unit at `i`, or nil past either end (JavaScript's undefined).
    subscript(i: Int) -> UInt16? { i >= 0 && i < u.count ? u[i] : nil }

    func slice(_ from: Int, _ to: Int? = nil) -> U16 {
        let end = min(to ?? u.count, u.count)
        let start = min(max(0, from), end)
        return U16(u[start..<end])
    }

    func text(_ from: Int, _ to: Int? = nil) -> String { slice(from, to).string }

    func starts(with prefix: String, at i: Int = 0) -> Bool {
        let p = Array(prefix.utf16)
        guard i >= 0, i + p.count <= u.count else { return false }
        return Array(u[i..<(i + p.count)]) == p
    }

    func index(of needle: String, from: Int) -> Int {
        let n = Array(needle.utf16)
        guard !n.isEmpty, from >= 0 else { return -1 }
        var i = from
        while i + n.count <= u.count {
            if u[i] == n[0], Array(u[i..<(i + n.count)]) == n { return i }
            i += 1
        }
        return -1
    }

    func index(of unit: UInt16, from: Int) -> Int {
        var i = max(0, from)
        while i < u.count {
            if u[i] == unit { return i }
            i += 1
        }
        return -1
    }

    func lines() -> [U16] {
        u.split(separator: 0x0A, omittingEmptySubsequences: false).map { U16($0) }
    }

    /// JavaScript's trim() is empty.
    var isBlank: Bool { u.allSatisfy(Chars.isSpace) }
}

enum Chars {
    static let newline: UInt16 = 0x0A
    static func c(_ s: Unicode.Scalar) -> UInt16 { UInt16(s.value) }

    /// JavaScript's \s.
    static func isSpace(_ c: UInt16) -> Bool {
        switch c {
        case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: true
        default: false
        }
    }

    /// /[\p{L}\p{N}_]/u, tested on one UTF-16 unit as JavaScript tests `s[i]`.
    static func isWord(_ c: UInt16?) -> Bool {
        guard let c else { return false }
        if c == 0x5F { return true }
        guard let scalar = Unicode.Scalar(UInt32(c)) else { return false }
        switch scalar.properties.generalCategory {
        case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter,
             .decimalNumber, .letterNumber, .otherNumber: return true
        default: return false
        }
    }

    /// ASCII punctuation: what a backslash escapes.
    static func isEscapable(_ c: UInt16?) -> Bool {
        guard let c else { return false }
        return (0x21...0x2F).contains(c) || (0x3A...0x40).contains(c) || (0x5B...0x60).contains(c) || (0x7B...0x7E).contains(c)
    }

    static func isAddressStop(_ c: UInt16) -> Bool { isSpace(c) || c == 0x3C || c == 0x3E }
    static func isDigit(_ c: UInt16?) -> Bool { c.map { (0x30...0x39).contains($0) } ?? false }
    static func isNameChar(_ c: UInt16?, dash: Bool) -> Bool {
        guard let c else { return false }
        return (0x30...0x39).contains(c) || (0x41...0x5A).contains(c) || (0x61...0x7A).contains(c) || c == 0x5F || (dash && c == 0x2D)
    }

    /// `.` in a JavaScript pattern doesn't match these (lines are already split at \n).
    static func isLineTerminator(_ c: UInt16) -> Bool { c == 0x0A || c == 0x0D || c == 0x2028 || c == 0x2029 }
}

// MARK: - Blocks

private struct Parser {
    let isCustomEmoji: (String) -> Bool

    enum Segment {
        case text(U16, midLine: Bool)
        case code(lang: String, text: String)
    }

    static func isQuoteLine(_ line: U16) -> Bool { line.starts(with: "> ") || line.string == ">" }

    /// Splits off fenced code: from "```" anywhere outside a quote to the next "```", across lines,
    /// as the server reads it. Quote lines keep their fences, and so does everything after a ">>> "
    /// line: the quote parses them itself.
    func fences(_ text: U16, quotes: Bool) -> [Segment] {
        var segments: [Segment] = []
        var start = 0
        var midLine = false
        var line = 0
        var from = 0
        while line < text.count {
            let newline = text.index(of: Chars.newline, from: line)
            let lineEnd = newline < 0 ? text.count : newline
            if quotes, from == line {
                let lineText = text.slice(line, lineEnd)
                if lineText.starts(with: ">>> ") { break }
                if Self.isQuoteLine(lineText) {
                    line = lineEnd + 1
                    from = line
                    continue
                }
            }
            let open = text.index(of: "```", from: from)
            if open < 0 || open >= lineEnd {
                line = lineEnd + 1
                from = line
                continue
            }
            let close = text.index(of: "```", from: open + 3)
            if close < 0 { break }
            var before = text.slice(start, open)
            if before.u.last == Chars.newline { before = before.slice(0, before.count - 1) }
            segments.append(.text(before, midLine: midLine))
            let body = text.slice(open + 3, close)
            var langEnd = 0
            while let c = body[langEnd], Chars.isNameChar(c, dash: true) || c == 0x2B { langEnd += 1 }
            var code: U16
            var lang = ""
            if langEnd > 0, body[langEnd] == Chars.newline {
                lang = body.text(0, langEnd)
                code = body.slice(langEnd + 1)
            } else {
                code = body.u.first == Chars.newline ? body.slice(1) : body
            }
            if code.u.last == Chars.newline { code = code.slice(0, code.count - 1) }
            segments.append(.code(lang: lang, text: code.string))
            var after = close + 3
            midLine = after < text.count && text[after] != Chars.newline
            if !midLine, after < text.count { after += 1 }
            start = after
            from = after
            if midLine {
                var lineStart = after
                while lineStart > 0, text[lineStart - 1] != Chars.newline { lineStart -= 1 }
                line = lineStart
            } else {
                line = after
            }
        }
        segments.append(.text(text.slice(start), midLine: midLine))
        return segments
    }

    func blocks(_ text: U16, quotes: Bool) -> [Markdown.Block] {
        var out: [Markdown.Block] = []
        for segment in fences(text, quotes: quotes) {
            switch segment {
            case let .code(lang, code): out.append(.code(lang: lang, text: code))
            case let .text(text, midLine): lines(text.lines(), midLine: midLine, quotes: quotes, into: &out)
            }
        }
        return out
    }

    /// The rest of a line after a pattern's marks, when it starts with something other than
    /// space and runs to the end: `(\S.*)$`.
    static func rest(_ line: U16, from i: Int) -> U16? {
        guard let first = line[i], !Chars.isSpace(first) else { return nil }
        let rest = line.slice(i)
        return rest.u.contains(where: Chars.isLineTerminator) ? nil : rest
    }

    /// `^(#{1,3}) +(\S.*)$`
    static func heading(_ line: U16) -> (Int, U16)? {
        var n = 0
        while line[n] == 0x23 { n += 1 }
        guard (1...3).contains(n), line[n] == 0x20 else { return nil }
        var i = n
        while line[i] == 0x20 { i += 1 }
        return rest(line, from: i).map { (n, $0) }
    }

    /// `^-# +(\S.*)$`
    static func subtext(_ line: U16) -> U16? {
        guard line.starts(with: "-# ") else { return nil }
        var i = 2
        while line[i] == 0x20 { i += 1 }
        return rest(line, from: i)
    }

    struct ItemMatch {
        let indent: String
        /// The number, for an ordered item.
        let number: Int?
        let text: U16
    }

    /// `^([ \t]*)([-*]|(\d{1,9})\.) +(\S.*)$`
    static func item(_ line: U16) -> ItemMatch? {
        var i = 0
        while line[i] == 0x20 || line[i] == 0x09 { i += 1 }
        let indent = line.text(0, i)
        var number: Int?
        if line[i] == 0x2D || line[i] == 0x2A {
            i += 1
        } else {
            var j = i
            while Chars.isDigit(line[j]) { j += 1 }
            guard (1...9).contains(j - i), line[j] == 0x2E else { return nil }
            number = Int(line.text(i, j))
            i = j + 1
        }
        guard line[i] == 0x20 else { return nil }
        while line[i] == 0x20 { i += 1 }
        return rest(line, from: i).map { ItemMatch(indent: indent, number: number, text: $0) }
    }

    /// Lines into blocks. `midLine`: the first continues one a fence ended on, so it is text.
    func lines(_ lines: [U16], midLine: Bool, quotes: Bool, into out: inout [Markdown.Block]) {
        var paragraph: [U16] = []
        func flush() {
            let text = U16(units: Array(paragraph.map(\.u).joined(separator: [Chars.newline])))
            if !text.isEmpty { out.append(.paragraph(inline(text))) }
            paragraph = []
        }
        var i = 0
        while i < lines.count {
            let line = lines[i]
            if i == 0, midLine {
                paragraph.append(line)
                i += 1
                continue
            }
            if quotes, line.starts(with: ">>> ") {
                let joined = U16(units: Array(lines[i...].map(\.u).joined(separator: [Chars.newline])))
                let rest = joined.slice(4)
                if !rest.isBlank {
                    flush()
                    // Quotes don't nest: inside one, ">" is text.
                    out.append(.quote(blocks(rest, quotes: false)))
                    return
                }
            }
            if quotes, Self.isQuoteLine(line) {
                var run: [U16] = []
                var end = i
                while end < lines.count, Self.isQuoteLine(lines[end]) {
                    run.append(lines[end].slice(2))
                    end += 1
                }
                if !U16(units: run.flatMap(\.u)).isBlank {
                    flush()
                    out.append(.quote(blocks(U16(units: Array(run.map(\.u).joined(separator: [Chars.newline]))), quotes: false)))
                } else {
                    paragraph.append(contentsOf: lines[i..<end])
                }
                i = end
                continue
            }
            if let (level, text) = Self.heading(line) {
                flush()
                out.append(.heading(level: level, inline(text)))
                i += 1
                continue
            }
            if let text = Self.subtext(line) {
                flush()
                out.append(.subtext(inline(text)))
                i += 1
                continue
            }
            if Self.item(line) != nil {
                flush()
                i = list(lines, from: i, into: &out)
                continue
            }
            paragraph.append(line)
            i += 1
        }
        flush()
    }

    final class DraftItem {
        var lines: [U16]
        var lists: [DraftList] = []
        init(_ line: U16) { lines = [line] }
    }

    final class DraftList {
        let ordered: Bool
        let start: Int
        var items: [DraftItem] = []
        init(_ match: ItemMatch) {
            ordered = match.number != nil
            start = match.number ?? 1
        }
    }

    static func indent(_ space: String) -> Int { space.replacingOccurrences(of: "\t", with: "    ").utf16.count }

    /// A list from line `i` on: items deeper than the one above them nest under it; an indented
    /// line that isn't an item goes on with the item above. Returns the first line after it.
    func list(_ lines: [U16], from start: Int, into out: inout [Markdown.Block]) -> Int {
        let first = Self.item(lines[start])!
        let root = DraftList(first)
        var stack: [(indent: Int, list: DraftList)] = [(Self.indent(first.indent), root)]
        var last: DraftItem?
        var i = start
        while i < lines.count {
            guard let item = Self.item(lines[i]) else {
                // /^[ \t]+\S/: an indented line goes on with the item above.
                var j = 0
                while lines[i][j] == 0x20 || lines[i][j] == 0x09 { j += 1 }
                if let last, j > 0, let c = lines[i][j], !Chars.isSpace(c) {
                    last.lines.append(Self.trim(lines[i]))
                    i += 1
                    continue
                }
                break
            }
            let indent = Self.indent(item.indent)
            let ordered = item.number != nil
            while stack.count > 1, indent < stack[stack.count - 1].indent { stack.removeLast() }
            var level = stack[stack.count - 1]
            let parent = level.list.items.last
            if indent > level.indent, let parent, stack.count < Markdown.maxListDepth {
                // Under the item above: in its list of this kind, or a new one.
                var nested = parent.lists.last
                if nested == nil || nested!.ordered != ordered {
                    nested = DraftList(item)
                    parent.lists.append(nested!)
                }
                level = (indent, nested!)
                stack.append(level)
            } else if ordered != level.list.ordered {
                // Another kind of list: at the top a new list starts, deeper it sits beside this one.
                if stack.count == 1 { break }
                let owner = stack[stack.count - 2].list
                let sibling = DraftList(item)
                owner.items[owner.items.count - 1].lists.append(sibling)
                level = (level.indent, sibling)
                stack[stack.count - 1] = level
            }
            let added = DraftItem(item.text)
            level.list.items.append(added)
            last = added
            i += 1
        }
        out.append(.list(finish(root)))
        return i
    }

    static func trim(_ line: U16) -> U16 {
        var a = 0
        var b = line.count
        while a < b, Chars.isSpace(line.u[a]) { a += 1 }
        while b > a, Chars.isSpace(line.u[b - 1]) { b -= 1 }
        return line.slice(a, b)
    }

    func finish(_ list: DraftList) -> Markdown.List {
        Markdown.List(ordered: list.ordered, start: list.start, items: list.items.map { item in
            Markdown.List.Item(
                children: inline(U16(units: Array(item.lines.map(\.u).joined(separator: [Chars.newline])))),
                lists: item.lists.map(finish)
            )
        })
    }

    // MARK: Inline

    struct Atom {
        enum Kind { case code, escape, keep }
        let end: Int
        let kind: Kind
        let text: String
    }

    static func run(_ s: U16, _ i: Int, _ c: UInt16) -> Int {
        var end = i
        while s[end] == c { end += 1 }
        return end - i
    }

    /// The pieces of `s` that formatting can't reach into, by where they start.
    func atoms(_ s: U16) -> [Int: Atom] {
        var atoms: [Int: Atom] = [:]
        var i = 0
        while i < s.count {
            let c = s.u[i]
            if c == 0x5C, Chars.isEscapable(s[i + 1]) {
                atoms[i] = Atom(end: i + 2, kind: .escape, text: s.text(i + 1, i + 2))
                i += 2
                continue
            }
            if c == 0x60 {
                // A run of backticks opens code that the next run of the same length on the line closes.
                let n = Self.run(s, i, 0x60)
                var close = -1
                var j = i + n
                while j < s.count, s.u[j] != Chars.newline {
                    if s.u[j] != 0x60 {
                        j += 1
                        continue
                    }
                    let m = Self.run(s, j, 0x60)
                    if m == n, j > i + n {
                        close = j
                        break
                    }
                    j += m
                }
                if close < 0 {
                    i += n
                    continue
                }
                var code = s.slice(i + n, close)
                // `` `x` ``: one space each side lets code start or end with a backtick.
                if code.count > 2, code.u.first == 0x20, code.u.last == 0x20, !code.isBlank { code = code.slice(1, code.count - 1) }
                atoms[i] = Atom(end: close + n, kind: .code, text: code.string)
                i = close + n
                continue
            }
            // Every "@name" whole, ":name:" of the community's emoji, and keycaps.
            var keep = 0
            if c == 0x3A {
                var j = i + 1
                while Chars.isNameChar(s[j], dash: false) { j += 1 }
                if j > i + 1, s[j] == 0x3A, isCustomEmoji(s.text(i + 1, j)) { keep = j + 1 - i }
            } else if c == 0x40 {
                var j = i + 1
                while Chars.isNameChar(s[j], dash: true) { j += 1 }
                if j > i + 1 { keep = j - i }
            } else if c == 0x23 || c == 0x2A || Chars.isDigit(c) {
                var j = i + 1
                if s[j] == 0xFE0F { j += 1 }
                if s[j] == 0x20E3 { keep = j + 1 - i }
            }
            if keep > 0 {
                atoms[i] = Atom(end: i + keep, kind: .keep, text: s.text(i, i + keep))
                i += keep
                continue
            }
            i += 1
        }
        return atoms
    }

    /// Where a web link (or a "<link>") that starts at `i` ends, or -1: by the server's rules,
    /// to whitespace or an angle bracket, and cut where code starts.
    static func linkEnd(_ s: U16, _ i: Int, _ atoms: [Int: Atom]) -> Int {
        let angle = s[i] == 0x3C
        let start = angle ? i + 1 : i
        guard s.starts(with: "http://", at: start) || s.starts(with: "https://", at: start) else { return -1 }
        var stop = start
        while stop < s.count, !Chars.isAddressStop(s.u[stop]), atoms[stop]?.kind != .code { stop += 1 }
        let url = Links.trim(s.text(start, stop))
        let length = url.utf16.count
        if angle { return Links.parses(url) && s[start + length] == 0x3E ? start + length + 1 : -1 }
        // Whether or not it is a web link, it reads as one piece.
        return start + max(length, 1)
    }

    /// For each "[", the "]" on its line that closes it, past nested pairs, code and escapes.
    static func bracketPairs(_ s: U16, _ atoms: [Int: Atom]) -> [Int: Int] {
        var pairs: [Int: Int] = [:]
        var open: [Int] = []
        var j = 0
        while j < s.count {
            if let atom = atoms[j] {
                j = atom.end
                continue
            }
            switch s.u[j] {
            case Chars.newline: open.removeAll()
            case 0x5B: open.append(j)
            case 0x5D: if let o = open.popLast() { pairs[o] = j }
            default: break
            }
            j += 1
        }
        return pairs
    }

    struct Destination {
        let text: String
        let end: Int
        /// Written `<address>`: no embed.
        let angle: Bool
    }

    static let maxAddress = 2048

    /// Reads the "(address)" of a masked link from `k`, just past its "(": to whitespace or an
    /// angle bracket, ending at the ")" that closes it, brackets inside it balanced.
    static func addressReader(_ s: U16) -> (Int) -> Destination? {
        let n = s.count
        var depth = [Int](repeating: 0, count: n + 1)
        for x in 0..<n { depth[x + 1] = depth[x] + (s.u[x] == 0x28 ? 1 : s.u[x] == 0x29 ? -1 : 0) }
        var below = [Int](repeating: -1, count: n + 1)
        var pending: [Int] = []
        for x in 0...n {
            while let p = pending.last, depth[x] < depth[p] {
                below[p] = x
                pending.removeLast()
            }
            pending.append(x)
        }
        var stop = [Int](repeating: n, count: n + 1)
        if n > 0 {
            for x in stride(from: n - 1, through: 0, by: -1) { stop[x] = Chars.isAddressStop(s.u[x]) ? x : stop[x + 1] }
        }
        return { k in
            guard k <= n else { return nil }
            if s[k] == 0x3C {
                guard k + 1 <= n else { return nil }
                let close = stop[k + 1]
                return close > k + 1 && close - k <= maxAddress && s[close] == 0x3E && s[close + 1] == 0x29
                    ? Destination(text: s.text(k + 1, close), end: close + 2, angle: true)
                    : nil
            }
            let close = below[k] - 1
            return close > k && close < stop[k] && close - k <= maxAddress
                ? Destination(text: s.text(k, close), end: close + 1, angle: false)
                : nil
        }
    }

    func inline(_ s: U16, depth: Int = 0, links: Bool = true) -> [Markdown.Inline] {
        Inline(parser: self, s: s, depth: depth, links: links).nodes()
    }

    /// One run of parseInline, with its state.
    final class Inline {
        let parser: Parser
        let s: U16
        let depth: Int
        let links: Bool
        let atoms: [Int: Atom]
        lazy var brackets = Parser.bracketPairs(s, atoms)
        lazy var address = Parser.addressReader(s)
        var nodes_: [Markdown.Inline] = []
        var text: [UInt16] = []
        /// A search for a closing mark that found none finds none from anywhere later either.
        var noCloserFrom: [String: Int] = [:]

        init(parser: Parser, s: U16, depth: Int, links: Bool) {
            self.parser = parser
            self.s = s
            self.depth = depth
            self.links = links
            atoms = parser.atoms(s)
        }

        func flush() {
            if !text.isEmpty { nodes_.append(.text(String(decoding: text, as: UTF16.self))) }
            text = []
        }

        /// The first closing mark after `from` (so the content isn't empty), past code and escapes.
        func closer(_ key: String, _ from: Int, _ closes: (Int) -> Bool) -> Int {
            if from >= (noCloserFrom[key] ?? .max) { return -1 }
            var j = from
            while j < s.count {
                if let atom = atoms[j] {
                    j = atom.end
                    continue
                }
                if j > from, closes(j) { return j }
                j += 1
            }
            noCloserFrom[key] = from
            return -1
        }

        /// `mark`...`mark` from `i`: the node, and where it ends; -1 if it doesn't close.
        func wrap(_ make: ([Markdown.Inline]) -> Markdown.Inline, _ mark: Int, _ i: Int, _ key: String, _ closes: (Int) -> Bool) -> Int {
            let from = i + mark
            let j = closer(key, from, closes)
            if j < 0 { return -1 }
            flush()
            nodes_.append(make(parser.inline(s.slice(from, j), depth: depth + 1, links: links)))
            return j + mark
        }

        func formatted(_ i: Int) -> Int {
            let s = self.s
            let c = s.u[i]
            let pipe: UInt16 = 0x7C, tilde: UInt16 = 0x7E, star: UInt16 = 0x2A, under: UInt16 = 0x5F
            if c == pipe, s[i + 1] == pipe { return wrap(Markdown.Inline.spoiler, 2, i, "||") { s[$0] == pipe && s[$0 + 1] == pipe } }
            if c == tilde, s[i + 1] == tilde { return wrap(Markdown.Inline.s, 2, i, "~~") { s[$0] == tilde && s[$0 + 1] == tilde } }
            if c == star {
                let run = Parser.run(s, i, star)
                if run >= 2 {
                    let end = wrap(Markdown.Inline.strong, 2, i, "**") { s[$0] == star && s[$0 + 1] == star && s[$0 + 2] != star }
                    if end > 0 { return end }
                }
                // *x*: opens before a non-space, closes after one, on a single *.
                if run == 1, let next = s[i + 1], !Chars.isSpace(next) {
                    return wrap(Markdown.Inline.em, 1, i, "*") { j in
                        s[j] == star && s[j - 1] != star && s[j + 1] != star && !(s[j - 1].map(Chars.isSpace) ?? false)
                    }
                }
                return -1
            }
            if c == under {
                let run = Parser.run(s, i, under)
                if run >= 2 {
                    let end = wrap(Markdown.Inline.u, 2, i, "__") { s[$0] == under && s[$0 + 1] == under && s[$0 + 2] != under }
                    if end > 0 { return end }
                }
                // _x_ only at word boundaries: snake_case_names stay as typed.
                if run == 1, !Chars.isWord(s[i - 1]), let next = s[i + 1], !Chars.isSpace(next) {
                    return wrap(Markdown.Inline.em, 1, i, "_") { j in
                        s[j] == under && s[j - 1] != under && s[j + 1] != under
                            && !(s[j - 1].map(Chars.isSpace) ?? false) && !Chars.isWord(s[j + 1])
                    }
                }
            }
            return -1
        }

        func maskedLink(_ i: Int) -> Int {
            guard let close = brackets[i], s[close + 1] == 0x28, let target = address(close + 2) else { return -1 }
            let label = s.slice(i + 1, close)
            let children = parser.inline(label, depth: depth + 1, links: false)
            let visible = Markdown.inlineText(children, reveal: true)
            let href = MarkdownLinks.webAddress(target.text)
            flush()
            if let href, !MarkdownLinks.isBlank(visible), !MarkdownLinks.looksLikeAddress(visible) {
                nodes_.append(.link(href: href, source: target.text, embed: !target.angle, children: MarkdownLinks.withoutBidi(children)))
            } else {
                // Not a link: the text as typed, and its address a plain link to where it really goes.
                nodes_.append(.text("["))
                nodes_.append(contentsOf: parser.inline(label, depth: depth + 1, links: links))
                nodes_.append(.text("]("))
                nodes_.append(.text(target.angle ? "<\(target.text)>" : target.text))
                nodes_.append(.text(")"))
            }
            return target.end
        }

        func nodes() -> [Markdown.Inline] {
            var i = 0
            while i < s.count {
                if let atom = atoms[i] {
                    if atom.kind == .keep {
                        text.append(contentsOf: atom.text.utf16)
                    } else {
                        // An escaped character is its own text, so nothing reads it with its neighbors.
                        flush()
                        nodes_.append(atom.kind == .code ? .code(atom.text) : .text(atom.text))
                    }
                    i = atom.end
                    continue
                }
                if s.u[i] == 0x68 || s.u[i] == 0x3C {
                    let end = Parser.linkEnd(s, i, atoms)
                    if end > i {
                        text.append(contentsOf: s.u[i..<end])
                        i = end
                        continue
                    }
                }
                if depth < Markdown.maxInlineDepth {
                    let end = links && s.u[i] == 0x5B ? maskedLink(i) : formatted(i)
                    if end > i {
                        i = end
                        continue
                    }
                }
                text.append(s.u[i])
                i += 1
            }
            flush()
            return nodes_
        }
    }
}

// MARK: - Masked link checks

enum MarkdownLinks {
    /// Characters that change direction; link text drops them, so its words can't be reordered.
    static func withoutBidi(_ nodes: [Markdown.Inline]) -> [Markdown.Inline] {
        nodes.map { node in
            switch node {
            case .text(let text): .text(stripBidi(text))
            case .code(let text): .code(stripBidi(text))
            case .strong(let c): .strong(withoutBidi(c))
            case .em(let c): .em(withoutBidi(c))
            case .u(let c): .u(withoutBidi(c))
            case .s(let c): .s(withoutBidi(c))
            case .spoiler(let c): .spoiler(withoutBidi(c))
            case let .link(href, source, embed, c): .link(href: href, source: source, embed: embed, children: withoutBidi(c))
            }
        }
    }

    static func stripBidi(_ text: String) -> String {
        String(String.UnicodeScalarView(text.unicodeScalars.filter { scalar in
            let v = scalar.value
            return !(v == 0x061C || v == 0x200E || v == 0x200F || (0x202A...0x202E).contains(v) || (0x2066...0x2069).contains(v))
        }))
    }

    /// Draws nothing: spaces, zero-width and format characters, lone combining marks, fillers.
    static func isBlank(_ text: String) -> Bool {
        text.unicodeScalars.allSatisfy { scalar in
            if scalar.value <= 0xFFFF, Chars.isSpace(UInt16(scalar.value)) { return true }
            switch scalar.value {
            case 0x115F, 0x1160, 0x3164, 0xFFA0, 0x2800: return true
            default: break
            }
            switch scalar.properties.generalCategory {
            case .spaceSeparator, .lineSeparator, .paragraphSeparator, .format, .nonspacingMark, .spacingMark, .enclosingMark: return true
            default: return false
            }
        }
    }

    private static let dot = "[.\\u3002\\uFF0E\\uFF61]"
    private static let label = "[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]*[\\p{L}\\p{N}])?"
    private static let domain = try! NSRegularExpression(
        pattern: "(?:\(label)\(dot))+(?:\\p{L}[\\p{L}\\p{N}-]*\\p{L}|xn--[a-z0-9-]+)(?![\\p{L}\\p{N}])", options: [.caseInsensitive])
    private static let ipv4 = try! NSRegularExpression(pattern: "[0-9]{1,3}(?:\(dot)[0-9]{1,3}){3}")
    /// JavaScript's \b before an ASCII word: no ASCII word character before it.
    private static let scheme = try! NSRegularExpression(
        pattern: "://|(?<![A-Za-z0-9_])www[0-9]*[.\\u3002\\uFF0E\\uFF61]|(?<![A-Za-z0-9_])(?:https?|ftp|file|mailto|javascript|data):",
        options: [.caseInsensitive])

    /// Whether link text could pass for an address: a scheme, "www.", a domain or an IP address,
    /// once compatibility forms are folded and what draws nothing is dropped.
    static func looksLikeAddress(_ text: String) -> Bool {
        let folded = String(String.UnicodeScalarView(text.precomposedStringWithCompatibilityMapping.unicodeScalars.filter { scalar in
            switch scalar.value {
            case 0x115F, 0x1160, 0x3164, 0xFFA0, 0x2800: return false
            default: break
            }
            switch scalar.properties.generalCategory {
            case .format, .nonspacingMark, .spacingMark, .enclosingMark: return false
            default: return true
            }
        }))
        let range = NSRange(folded.startIndex..., in: folded)
        return [scheme, domain, ipv4].contains { $0.firstMatch(in: folded, range: range) != nil }
    }

    /// Where a masked link may go: an http(s) address with a host, normalized as a browser
    /// writes it (lowercase scheme and host, the host in punycode, "/" for an empty path).
    static func webAddress(_ text: String) -> String? {
        guard let parts = URLComponents(string: text), let scheme = parts.scheme?.lowercased(),
              scheme == "http" || scheme == "https", let host = parts.host, !host.isEmpty,
              let ascii = Punycode.host(host) else { return nil }
        var href = scheme + "://"
        if let user = parts.percentEncodedUser {
            href += user
            if let password = parts.percentEncodedPassword { href += ":" + password }
            href += "@"
        }
        href += ascii
        if let port = parts.port, !(scheme == "http" && port == 80), !(scheme == "https" && port == 443) { href += ":\(port)" }
        let path = parts.percentEncodedPath
        href += path.isEmpty ? "/" : path
        if let query = parts.percentEncodedQuery { href += "?" + query }
        if let fragment = parts.percentEncodedFragment { href += "#" + fragment }
        return href
    }
}

/// Hosts in ASCII, as a browser's address bar writes them (RFC 3492 for each non-ASCII label).
enum Punycode {
    static func host(_ host: String) -> String? {
        let labels = host.lowercased().precomposedStringWithCanonicalMapping.split(separator: ".", omittingEmptySubsequences: false)
        var out: [String] = []
        for label in labels {
            if label.unicodeScalars.allSatisfy(\.isASCII) {
                out.append(String(label))
            } else {
                guard let encoded = encode(String(label)) else { return nil }
                out.append("xn--" + encoded)
            }
        }
        return out.joined(separator: ".")
    }

    static func encode(_ input: String) -> String? {
        let base = 36, tMin = 1, tMax = 26, skew = 38, damp = 700
        let scalars = input.unicodeScalars.map { Int($0.value) }
        var output = scalars.filter { $0 < 0x80 }.map { Character(Unicode.Scalar(UInt8($0))) }
        let basic = output.count
        var handled = basic
        if basic > 0 { output.append("-") }
        var n = 0x80, delta = 0, bias = 72
        func digit(_ d: Int) -> Character { Character(Unicode.Scalar(UInt8(d < 26 ? d + 97 : d + 22))) }
        func adapt(_ delta: Int, _ points: Int, _ first: Bool) -> Int {
            var delta = first ? delta / damp : delta / 2
            delta += delta / points
            var k = 0
            while delta > ((base - tMin) * tMax) / 2 {
                delta /= base - tMin
                k += base
            }
            return k + (base - tMin + 1) * delta / (delta + skew)
        }
        while handled < scalars.count {
            guard let m = scalars.filter({ $0 >= n }).min() else { return nil }
            delta += (m - n) * (handled + 1)
            n = m
            for c in scalars {
                if c < n { delta += 1 }
                if c == n {
                    var q = delta
                    var k = base
                    while true {
                        let t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias
                        if q < t { break }
                        output.append(digit(t + (q - t) % (base - t)))
                        q = (q - t) / (base - t)
                        k += base
                    }
                    output.append(digit(q))
                    bias = adapt(delta, handled + 1, handled == basic)
                    delta = 0
                    handled += 1
                }
            }
            delta += 1
            n += 1
        }
        return String(output)
    }
}
