import FluxChat
import SwiftUI
import UIKit

/// What a message body needs besides its text: who reads it (their own mentions take the mention
/// color), the community's emoji pictures, and whether its spoilers are open.
struct BodyContext: Equatable {
    var me: String
    var emoji: [String: UIImage] = [:]
    var spoilersShown = false
}

/// A message's text, drawn from Markup's blocks the way the desktop draws them: links in the
/// accent, mention pills (yours in the mention blue), code on the field color, quotes behind a
/// rule, headings, lists and fenced code.
struct MessageBlocks: View {
    let blocks: [Markup.Block]
    let context: BodyContext
    var color: Color = Theme.textPrimary
    /// Appended to the last paragraph, as the desktop shows it.
    var edited = false
    var emojiOnly = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(blocks.indices, id: \.self) { index in
                block(blocks[index], last: index == blocks.count - 1)
            }
        }
    }

    @ViewBuilder
    private func block(_ block: Markup.Block, last: Bool) -> some View {
        switch block {
        case .paragraph(let inline):
            paragraph(inline, step: .lg, weight: .regular, color: color, edited: edited && last)
        case let .heading(level, inline):
            paragraph(inline, step: level == 1 ? .xl2 : level == 2 ? .xl : .lg, weight: .semibold, color: color, edited: edited && last)
                .padding(.top, 4)
        case .subtext(let inline):
            paragraph(inline, step: .xs, weight: .regular, color: Theme.textMuted, edited: edited && last)
        case .quote(let inner):
            HStack(alignment: .top, spacing: 0) {
                RoundedRectangle(cornerRadius: 1)
                    .fill(Theme.textPrimary.opacity(0.2))
                    .frame(width: 2)
                MessageBlocks(blocks: inner, context: context, color: Theme.textSecondary, edited: edited && last)
                    .padding(.leading, 12)
            }
            .padding(.vertical, 2)
            .fixedSize(horizontal: false, vertical: true)
        case let .list(ordered, start, items):
            VStack(alignment: .leading, spacing: 2) {
                let markers = Self.markers(ordered: ordered, start: start, items: items)
                ForEach(items.indices, id: \.self) { index in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(markers[index])
                            .type(.lg)
                            .monospacedDigit()
                            .foregroundStyle(Theme.textMuted)
                        paragraph(items[index].blocks, step: .lg, weight: .regular, color: color,
                                  edited: edited && last && index == items.count - 1)
                    }
                    .padding(.leading, CGFloat(items[index].depth) * 16)
                }
            }
        case let .code(language, text):
            CodeBlock(language: language, text: text)
        }
    }

    private func paragraph(_ inline: [Markup.Inline], step: TypeStep, weight: Inter.Weight, color: Color, edited: Bool) -> some View {
        let size = emojiOnly ? 40 : step.size
        var text = InlineText(context: context, size: size, color: color).text(inline, weight: weight)
        if edited {
            text = Text("\(text) \(Text("(edited)").font(Inter.font(12)).foregroundStyle(Theme.textMuted))")
        }
        let extra = max(0, step.leading - Inter.uiFont(step.size).lineHeight)
        return text
            .tracking(step.tracking * step.size)
            .lineSpacing(emojiOnly ? 0 : extra)
            .padding(.vertical, emojiOnly ? 2 : extra / 2)
            .fixedSize(horizontal: false, vertical: true)
            .tint(Theme.accent)
    }

    /// "•" and its smaller kin by depth; numbers count within their own level.
    static func markers(ordered: Bool, start: Int, items: [Markup.ListItem]) -> [String] {
        var counters: [Int: Int] = [:]
        return items.map { item in
            for deeper in counters.keys where deeper > item.depth { counters[deeper] = nil }
            if ordered {
                let number = (counters[item.depth] ?? ((item.depth == 0 ? start : 1) - 1)) + 1
                counters[item.depth] = number
                return "\(number)."
            }
            return ["•", "◦", "▪"][item.depth % 3]
        }
    }
}

/// Inline runs as one Text: styles as attributes, the community's emoji as pictures in the line.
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
        var hidden = false
        var shownSpoiler = false
    }

    func text(_ inline: [Markup.Inline], weight: Inter.Weight) -> Text {
        var pieces: [Text] = []
        var run = AttributedString()
        func flush() {
            if !run.characters.isEmpty {
                pieces.append(Text(run))
                run = AttributedString()
            }
        }

        func add(_ string: String, _ style: Style, font: Font? = nil, foreground: Color? = nil, background: Color? = nil) {
            var piece = AttributedString(string)
            piece.font = font ?? Inter.font(size, style.weight, italic: style.italic)
            piece.foregroundColor = style.hidden ? Theme.bgHover : (foreground ?? (style.link == nil ? color : Theme.accent))
            if style.hidden {
                piece.backgroundColor = Theme.bgHover
            } else if style.shownSpoiler {
                piece.backgroundColor = Theme.pressed
            } else if let background {
                piece.backgroundColor = background
            }
            if style.underline { piece.underlineStyle = .single }
            if style.strike { piece.strikethroughStyle = .single }
            // A hidden spoiler is no link: nothing in it may be read or followed until it's shown.
            if let link = style.link, !style.hidden { piece.link = link }
            run.append(piece)
        }

        func walk(_ inline: [Markup.Inline], _ style: Style) {
            for piece in inline {
                switch piece {
                case .text(let string):
                    add(string, style)
                case .bold(let inner):
                    var next = style
                    next.weight = .bold
                    walk(inner, next)
                case .italic(let inner):
                    var next = style
                    next.italic = true
                    walk(inner, next)
                case .underline(let inner):
                    var next = style
                    next.underline = true
                    walk(inner, next)
                case .strike(let inner):
                    var next = style
                    next.strike = true
                    walk(inner, next)
                case .spoiler(let inner):
                    var next = style
                    if context.spoilersShown { next.shownSpoiler = true } else { next.hidden = true }
                    walk(inner, next)
                case .code(let code):
                    add(code, style, font: .system(size: size * 0.84, design: .monospaced),
                        foreground: Theme.textPrimary, background: Theme.bgInput)
                case let .link(inner, url):
                    var next = style
                    next.link = URL(string: url)
                    walk(inner, next)
                case .mention(let name):
                    let yours = ["everyone", "here", context.me.lowercased()].contains(name.lowercased())
                    var mention = style
                    mention.weight = .medium
                    add("@\(name)", mention,
                        foreground: yours ? Theme.mention : Theme.accent,
                        background: yours ? Theme.mention.opacity(0.18) : Theme.accentSoft)
                case .customEmoji(let name):
                    if let image = context.emoji[name], !style.hidden {
                        flush()
                        pieces.append(Text(Image(uiImage: Self.sized(image, to: size * 1.375))).baselineOffset(-size * 0.25))
                    } else {
                        add(":\(name):", style)
                    }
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

/// Fenced code: mono on the field color with a hairline, scrolling sideways. Its language is a
/// small label on the right of a line of its own, since code that scrolls can't flow round it as
/// it does on the desktop.
struct CodeBlock: View {
    let language: String
    let text: String

    var body: some View {
        VStack(alignment: .trailing, spacing: 0) {
            if !language.isEmpty {
                Text(language)
                    .type(.label)
                    .foregroundStyle(Theme.textMuted)
                    .padding(.top, 6)
                    .padding(.horizontal, 12)
            }
            ScrollView(.horizontal, showsIndicators: false) {
                Text(verbatim: text)
                    .font(.system(size: 13, design: .monospaced))
                    .lineSpacing(4)
                    .foregroundStyle(Theme.textPrimary)
                    .padding(.top, language.isEmpty ? 8 : 2)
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
