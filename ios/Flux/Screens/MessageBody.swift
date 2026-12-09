import FluxChat
import SwiftUI
import UIKit

/// What a message body needs besides its text: who reads it (their own mentions take the mention
/// color), the community's members and emoji, and which of its spoilers are open.
struct BodyContext: Equatable {
    var me: String
    var emoji: [String: UIImage] = [:]
    var markup = Markup.Context()
    /// The spoilers shown, by their number in the message (in drawing order, as the desktop
    /// numbers them).
    var revealed: Set<Int> = []
}

/// A hidden spoiler is drawn as a link to this, so a tap on it reaches the row (`revealSpoiler`).
enum SpoilerLink {
    static let scheme = "flux-spoiler"

    static func url(_ number: Int) -> URL { URL(string: "\(scheme):\(number)")! }

    static func number(_ url: URL) -> Int? {
        url.scheme == scheme ? Int(url.absoluteString.dropFirst(scheme.count + 1)) : nil
    }
}

/// A masked link ([text](url)) shows text instead of its address, so it never opens directly: it
/// is drawn as a link to this, and the row asks first, showing the whole address (the desktop's
/// MessageGuard and confirmLink.ts).
enum MaskedLink {
    static let scheme = "flux-masked"

    static func url(_ href: String) -> URL? {
        var parts = URLComponents()
        parts.scheme = scheme
        parts.path = "link"
        parts.queryItems = [URLQueryItem(name: "to", value: href)]
        return parts.url
    }

    /// Where a masked link goes, if `url` is one.
    static func target(_ url: URL) -> URL? {
        guard url.scheme == scheme,
              let to = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "to" })?.value
        else { return nil }
        return URL(string: to)
    }
}

extension View {
    /// What a tap on a message's text does: a hidden spoiler shows, a masked link asks first, and
    /// any other link opens as usual.
    func messageLinks(reveal: @escaping (Int) -> Void = { _ in }, confirm: @escaping (URL) -> Void) -> some View {
        environment(\.openURL, OpenURLAction { url in
            if let number = SpoilerLink.number(url) {
                reveal(number)
                return .handled
            }
            if let target = MaskedLink.target(url) {
                confirm(target)
                return .handled
            }
            return .systemAction
        })
    }
}

extension View {
    /// Masked links in what this holds ask before they open: the whole address, its host set
    /// apart, and Open sends exactly that address on (MessageGuard.tsx's dialog).
    func confirmingLinks(_ asking: Binding<URL?>? = nil) -> some View {
        modifier(LinkConfirmation(external: asking))
    }
}

private struct LinkConfirmation: ViewModifier {
    let external: Binding<URL?>?
    @State private var own: URL?

    private var asking: Binding<URL?> { external ?? $own }

    // `Self.Content`: FluxChat has a Content of its own.
    func body(content: Self.Content) -> some View {
        content
            .messageLinks(confirm: { asking.wrappedValue = $0 })
            .alert("Open link", isPresented: Binding(get: { asking.wrappedValue != nil }, set: { if !$0 { asking.wrappedValue = nil } }),
                   presenting: asking.wrappedValue) { url in
                Button("Cancel", role: .cancel) {}
                Button("Open") { UIApplication.shared.open(url) }
            } message: { url in
                // The host set apart, then the whole address (MessageGuard.tsx's LinkAddress).
                Text("\(url.host() ?? url.absoluteString)\n\(url.absoluteString)")
            }
    }
}

/// A message's text, drawn from Markdown's blocks the way the desktop draws them: links in the
/// accent, mention pills (yours in the mention blue), code on the field color, quotes behind a
/// rule, headings, subtext, nested lists, fenced code, and spoilers hidden until tapped.
struct MessageBlocks: View {
    let blocks: [Markdown.Block]
    let context: BodyContext
    var color: Color = Theme.textPrimary
    /// Appended to the last paragraph, as the desktop shows it.
    var edited = false
    var emojiOnly = false
    /// The number of the first spoiler here: blocks inside a quote go on counting.
    var firstSpoiler = 0
    /// The reader's Dynamic Type, as a factor on the type steps.
    private(set) var scale: CGFloat = 1
    @Environment(\.dynamicTypeSize) private var dynamicType

    var body: some View {
        let starts = SpoilerCount.starts(blocks, from: firstSpoiler)
        var scaled = self
        scaled.scale = Inter.scale(dynamicType)
        return VStack(alignment: .leading, spacing: 4) {
            ForEach(blocks.indices, id: \.self) { index in
                scaled.block(blocks[index], last: index == blocks.count - 1, spoiler: starts[index])
            }
        }
    }

    @ViewBuilder
    private func block(_ block: Markdown.Block, last: Bool, spoiler: Int) -> some View {
        switch block {
        case .paragraph(let inline):
            paragraph(inline, step: .lg, weight: .regular, color: color, edited: edited && last, spoiler: spoiler)
        case let .heading(level, inline):
            paragraph(inline, step: level == 1 ? .xl2 : level == 2 ? .xl : .lg, weight: .semibold, color: color,
                      edited: edited && last, spoiler: spoiler)
                .padding(.top, 4)
        case .subtext(let inline):
            paragraph(inline, step: .xs, weight: .regular, color: Theme.textMuted, edited: edited && last, spoiler: spoiler)
        case .quote(let inner):
            HStack(alignment: .top, spacing: 0) {
                RoundedRectangle(cornerRadius: 1)
                    .fill(Theme.textPrimary.opacity(0.2))
                    .frame(width: 2)
                MessageBlocks(blocks: inner, context: context, color: Theme.textSecondary, edited: edited && last, firstSpoiler: spoiler)
                    .padding(.leading, 12)
            }
            .padding(.vertical, 2)
            .fixedSize(horizontal: false, vertical: true)
        case .list(let list):
            ListView(list: list, depth: 0, blocks: self, edited: edited && last, spoiler: spoiler)
        case let .code(lang, text):
            CodeBlock(language: lang, text: text)
        }
    }

    func paragraph(_ inline: [Markdown.Inline], step: TypeStep, weight: Inter.Weight, color: Color, edited: Bool, spoiler: Int) -> some View {
        let size = (emojiOnly ? 40 : step.size) * scale
        var text = InlineText(context: context, size: size, color: color).text(inline, weight: weight, firstSpoiler: spoiler)
        if edited {
            text = Text("\(text) \(Text("(edited)").font(Inter.font(12 * scale)).foregroundStyle(Theme.textMuted))")
        }
        let extra = max(0, step.leading * scale - Inter.uiFont(step.size * scale).lineHeight)
        return text
            .tracking(step.tracking * size)
            .lineSpacing(emojiOnly ? 0 : extra)
            .padding(.vertical, emojiOnly ? 2 : extra / 2)
            .fixedSize(horizontal: false, vertical: true)
            .tint(Theme.accent)
    }

    /// A list and the lists under its items: "•" and its smaller kin by depth, numbers from the
    /// list's own start.
    private struct ListView: View {
        let list: Markdown.List
        let depth: Int
        let blocks: MessageBlocks
        let edited: Bool
        let spoiler: Int

        var body: some View {
            var next = spoiler
            let starts = list.items.map { item -> Int in
                defer { next += SpoilerCount.inItem(item) }
                return next
            }
            VStack(alignment: .leading, spacing: 2) {
                ForEach(list.items.indices, id: \.self) { index in
                    let item = list.items[index]
                    let lastItem = index == list.items.count - 1
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(list.ordered ? "\(list.start + index)." : ["•", "◦", "▪"][depth % 3])
                            .type(.lg)
                            .monospacedDigit()
                            .foregroundStyle(Theme.textMuted)
                        blocks.paragraph(item.children, step: .lg, weight: .regular, color: blocks.color,
                                         edited: edited && lastItem && item.lists.isEmpty, spoiler: starts[index])
                    }
                    let nestedStarts = SpoilerCount.nestedStarts(item, from: starts[index])
                    ForEach(item.lists.indices, id: \.self) { n in
                        ListView(list: item.lists[n], depth: depth + 1, blocks: blocks,
                                 edited: edited && lastItem && n == item.lists.count - 1, spoiler: nestedStarts[n])
                            .padding(.leading, 16)
                    }
                }
            }
        }
    }
}

/// Spoilers numbered as the desktop draws them: through the blocks in order, each list item's
/// text before the lists under it, a spoiler before what it holds.
enum SpoilerCount {
    static func inInline(_ nodes: [Markdown.Inline]) -> Int {
        nodes.reduce(0) { total, node in
            switch node {
            case .text, .code: total
            case .spoiler(let c): total + 1 + inInline(c)
            case .strong(let c), .em(let c), .u(let c), .s(let c), .link(_, _, _, let c): total + inInline(c)
            }
        }
    }

    static func inItem(_ item: Markdown.List.Item) -> Int {
        inInline(item.children) + item.lists.reduce(0) { $0 + inList($1) }
    }

    static func inList(_ list: Markdown.List) -> Int { list.items.reduce(0) { $0 + inItem($1) } }

    static func inBlock(_ block: Markdown.Block) -> Int {
        switch block {
        case .paragraph(let c), .heading(_, let c), .subtext(let c): inInline(c)
        case .list(let list): inList(list)
        case .quote(let blocks): blocks.reduce(0) { $0 + inBlock($1) }
        case .code: 0
        }
    }

    static func starts(_ blocks: [Markdown.Block], from first: Int) -> [Int] {
        var next = first
        return blocks.map { block in
            defer { next += inBlock(block) }
            return next
        }
    }

    static func nestedStarts(_ item: Markdown.List.Item, from first: Int) -> [Int] {
        var next = first + inInline(item.children)
        return item.lists.map { list in
            defer { next += inList(list) }
            return next
        }
    }
}

/// Inline nodes as one Text: styles as attributes, the community's emoji as pictures in the line.
@MainActor
struct InlineText {
    let context: BodyContext
    let size: CGFloat
    let color: Color

    private struct Style {
        var weight: Inter.Weight
        var italic = false
        var underline = false
        var strike = false
        var link: URL?
        /// The hidden spoiler this is in: drawn as a block, and a tap shows it.
        var hiddenIn: Int?
        var shownSpoiler = false
    }

    func text(_ inline: [Markdown.Inline], weight: Inter.Weight, firstSpoiler: Int = 0) -> Text {
        var pieces: [Text] = []
        var run = AttributedString()
        var nextSpoiler = firstSpoiler
        func flush() {
            if !run.characters.isEmpty {
                pieces.append(Text(run))
                run = AttributedString()
            }
        }

        func add(_ string: String, _ style: Style, font: Font? = nil, foreground: Color? = nil, background: Color? = nil) {
            var piece = AttributedString(string)
            piece.font = font ?? Inter.font(size, style.weight, italic: style.italic)
            let hidden = style.hiddenIn != nil
            // As the desktop's `.msg-spoiler`: hidden, clear text on the primary text at 16%;
            // shown, the hover modifier behind it.
            piece.foregroundColor = hidden ? .clear : (foreground ?? (style.link == nil ? color : Theme.accent))
            if hidden {
                piece.backgroundColor = Theme.textPrimary.opacity(0.16)
            } else if style.shownSpoiler {
                piece.backgroundColor = Theme.modifierHover
            } else if let background {
                piece.backgroundColor = background
            }
            if style.underline { piece.underlineStyle = .single }
            if style.strike { piece.strikethroughStyle = .single }
            // A hidden spoiler is no link: nothing in it may be followed until it is shown.
            if let spoiler = style.hiddenIn {
                piece.link = SpoilerLink.url(spoiler)
            } else if let link = style.link {
                piece.link = link
            }
            run.append(piece)
        }

        func content(_ string: String, _ style: Style) {
            for piece in Content.runs(string, memberNames: context.markup.memberNames, customEmoji: context.markup.customEmoji) {
                switch piece {
                case .text(let text):
                    add(text, style)
                case .link(let url):
                    var linked = style
                    if linked.link == nil { linked.link = URL(string: url) }
                    add(url, linked)
                case .mention(let name):
                    let yours = ["everyone", "here", context.me.lowercased()].contains(name.lowercased())
                    var mention = style
                    mention.weight = .medium
                    // Someone with a nickname here is shown by it, as the desktop's mentions are.
                    add("@\(context.markup.nicknames[name] ?? name)", mention,
                        foreground: yours ? Theme.mention : Theme.accent,
                        background: yours ? Theme.mention.opacity(0.18) : Theme.accentSoft)
                case .customEmoji(let name):
                    if let image = context.emoji[name], style.hiddenIn == nil {
                        flush()
                        pieces.append(Text(Image(uiImage: Self.sized(image, to: size * 1.375))).baselineOffset(-size * 0.25))
                    } else {
                        add(":\(name):", style)
                    }
                }
            }
        }

        func walk(_ inline: [Markdown.Inline], _ style: Style) {
            for node in inline {
                var next = style
                switch node {
                case .text(let string):
                    content(string, style)
                case .code(let code):
                    add(code, style, font: .system(size: size * 0.84, design: .monospaced),
                        foreground: Theme.textPrimary, background: Theme.bgInput)
                case .strong(let inner):
                    next.weight = .bold
                    walk(inner, next)
                case .em(let inner):
                    next.italic = true
                    walk(inner, next)
                case .u(let inner):
                    next.underline = true
                    walk(inner, next)
                case .s(let inner):
                    next.strike = true
                    walk(inner, next)
                case .spoiler(let inner):
                    let number = nextSpoiler
                    nextSpoiler += 1
                    if next.hiddenIn == nil, !context.revealed.contains(number) {
                        next.hiddenIn = number
                    } else if next.hiddenIn == nil {
                        next.shownSpoiler = true
                    }
                    walk(inner, next)
                case let .link(href, _, _, inner):
                    // Its text isn't its address: opening it asks first.
                    next.link = MaskedLink.url(href)
                    walk(inner, next)
                }
            }
        }

        walk(inline, Style(weight: weight))
        flush()
        guard var result = pieces.first else { return Text(verbatim: "") }
        for piece in pieces.dropFirst() { result = Text("\(result)\(piece)") }
        return result
    }

    /// A picture scaled to sit in a line of text (Text draws an Image at its own size).
    @MainActor
    private static var sizedCache: [String: UIImage] = [:]

    @MainActor
    static func sized(_ image: UIImage, to side: CGFloat) -> UIImage {
        let key = "\(ObjectIdentifier(image).hashValue)-\(side)"
        if let cached = sizedCache[key] { return cached }
        let aspect = image.size.height > 0 ? image.size.width / image.size.height : 1
        let size = aspect >= 1 ? CGSize(width: side, height: side / aspect) : CGSize(width: side * aspect, height: side)
        let sized = UIGraphicsImageRenderer(size: size).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
        sizedCache[key] = sized
        return sized
    }
}

/// Fenced code: mono on the field color with a hairline, scrolling sideways. A line of its own
/// above it holds its language and Copy: code that scrolls can't flow round a label as it does on
/// the desktop, and a phone can't select a block of it the way a pointer does.
struct CodeBlock: View {
    let language: String
    let text: String
    @State private var copied = false
    @Environment(\.dynamicTypeSize) private var dynamicType

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 4) {
                Text(language)
                    .type(.label)
                    .foregroundStyle(Theme.textMuted)
                Spacer(minLength: 8)
                Button {
                    UIPasteboard.general.string = text
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    copied = true
                    Task {
                        try? await Task.sleep(for: .seconds(1.5))
                        copied = false
                    }
                } label: {
                    HStack(spacing: 4) {
                        IconView(icon: copied ? .check : .copy, size: 13)
                        Text(copied ? "Copied" : "Copy").type(.xs, .medium)
                    }
                    .foregroundStyle(copied ? Theme.accent : Theme.textSecondary)
                    .padding(.horizontal, 8)
                    .frame(minHeight: 28)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copied ? "Copied" : "Copy code")
            }
            .padding(.leading, 12)
            .padding(.trailing, 4)
            .padding(.top, 2)
            ScrollView(.horizontal, showsIndicators: false) {
                Text(verbatim: text)
                    .font(.system(size: 13 * Inter.scale(dynamicType), design: .monospaced))
                    .lineSpacing(4)
                    .foregroundStyle(Theme.textPrimary)
                    .padding(.bottom, 8)
                    .padding(.horizontal, 12)
            }
        }
        .background(Theme.bgInput)
        .clipShape(RoundedRectangle(cornerRadius: Theme.radiusMedium))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(Theme.border))
        .padding(.vertical, 4)
    }
}
