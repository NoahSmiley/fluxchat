import Foundation
import Testing
@testable import FluxChat

/// The blocks as the cases file writes them (Fixtures/markup-cases.json explains the notation).
func describe(_ blocks: [Markup.Block]) -> String {
    blocks.map(describe).joined(separator: " ")
}

func describe(_ block: Markup.Block) -> String {
    switch block {
    case .paragraph(let inline): "p(\(describe(inline)))"
    case let .heading(level, inline): "h\(level)(\(describe(inline)))"
    case .subtext(let inline): "sub(\(describe(inline)))"
    case .quote(let blocks): "quote[\(describe(blocks))]"
    case let .list(ordered, start, items):
        "\(ordered ? "ol@\(start)" : "ul")[\(items.map { "d\($0.depth)(\(describe($0.blocks)))" }.joined(separator: " "))]"
    case let .code(language, text): "code[\(language)](\"\(text)\")"
    }
}

func describe(_ inline: [Markup.Inline]) -> String {
    inline.map { piece in
        switch piece {
        case .text(let text): "\"\(text)\""
        case .bold(let inner): "b(\(describe(inner)))"
        case .italic(let inner): "i(\(describe(inner)))"
        case .underline(let inner): "u(\(describe(inner)))"
        case .strike(let inner): "s(\(describe(inner)))"
        case .spoiler(let inner): "spoiler(\(describe(inner)))"
        case .code(let text): "code(\"\(text)\")"
        case let .link(inner, url): "link(\(url))[\(describe(inner))]"
        case .mention(let name): "@\(name)"
        case .customEmoji(let name): ":\(name):"
        }
    }.joined(separator: " ")
}

struct MarkupCase: Decodable, CustomTestStringConvertible {
    let name: String
    let text: String
    let members: [String]?
    let emoji: [String]?
    let expect: String

    var testDescription: String { name }
}

func markupCases() throws -> [MarkupCase] {
    struct File: Decodable { let cases: [MarkupCase] }
    return try JSONDecoder().decode(File.self, from: fixture("markup-cases.json")).cases
}

@Suite struct MarkupTests {
    @Test(arguments: try markupCases())
    func readsAsTheCasesSay(_ example: MarkupCase) {
        let context = Markup.Context(memberNames: Set(example.members ?? []), customEmoji: Set(example.emoji ?? []))
        #expect(describe(Markup.blocks(example.text, context)) == example.expect)
    }

    @Test func linksFollowTheDesktopsTrimming() {
        #expect(Links.trim("https://x.org/a.") == "https://x.org/a")
        #expect(Links.trim("https://x.org/a)") == "https://x.org/a")
        #expect(Links.trim("https://x.org/(a)") == "https://x.org/(a)")
        #expect(Links.trim("https://x.org/a\"*_~") == "https://x.org/a")
        #expect(!Links.parses("https://"))
        #expect(!Links.parses("ftp://x.org"))
    }
}

@Suite struct ReplyTests {
    @Test func aReplyIsAQuoteOfTheFirstLine() {
        let (reply, body) = Replies.parse("> @maya: the build is green\nnice", memberNames: [])
        #expect(reply == ReplyQuote(author: "maya", text: "the build is green", ping: true))
        #expect(body == "nice")
        // Without the ping, only a member's name makes it a reply; anything else is a quote.
        #expect(Replies.parse("> maya: hi\nyo", memberNames: ["maya"]).reply?.ping == false)
        #expect(Replies.parse("> someone: hi\nyo", memberNames: ["maya"]).reply == nil)
        #expect(Replies.parse("> @maya: one line only", memberNames: []).reply == nil)
    }

    @Test func composingDefusesTheQuotesMentions() {
        let original = "> @tim: older\n@everyone the ```swift\nbuild``` is   green and long enough"
        let reply = Replies.compose(author: "maya", original: original, body: "on it", ping: true)
        // Fences go, as the desktop's snippet drops every ``` and the language after one.
        #expect(reply == "> @maya: @\u{2060}everyone the build is green and long enough\non it")
        #expect(Replies.compose(author: "maya", original: "", body: "nice", ping: false) == "> maya: Attachment\nnice")
        // Read back, the reply names its author and doesn't mention everyone.
        #expect(Replies.parse(reply).reply?.author == "maya")
        #expect(!Mentions.mentions(Replies.parse(reply).reply!.text, "noah"))
    }

    @Test func snippetsAreOneShortLine() {
        let long = String(repeating: "word ", count: 40)
        let snippet = Replies.snippet(of: long)
        #expect(snippet.count == 120)
        #expect(snippet.hasSuffix("word…") || snippet.hasSuffix("wor…") || snippet.last == "…")
        #expect(Replies.snippet(of: "a\n\n  b") == "a b")
    }

    @Test func mentionsFollowTheDesktopsRule() {
        #expect(Mentions.mentions("hey @Noah!", "noah"))
        #expect(Mentions.mentions("@here look", "noah"))
        #expect(!Mentions.mentions("a@everyone", "noah"))
        #expect(!Mentions.mentions("@noahs", "noah"))
        #expect(Mentions.mentions("@noah-", "noah"))
        #expect(Mentions.mentions("@n.o", "n.o"))
        // A reply that pings you speaks to you; one that only quotes your mention doesn't.
        #expect(Replies.mentionsMe("> @noah: hi\nok", username: "noah"))
        #expect(!Replies.mentionsMe("> tim: @noah hi\nok", username: "noah", memberNames: ["tim"]))
    }

    @Test func emojiOnlyMessages() {
        #expect(EmojiText.isEmojiOnly("👍"))
        #expect(EmojiText.isEmojiOnly(" 🔥🔥 ❤️ "))
        #expect(EmojiText.isEmojiOnly("👍🏽 1️⃣"))
        #expect(EmojiText.isEmojiOnly(":blobcat:", customEmoji: ["blobcat"]))
        #expect(!EmojiText.isEmojiOnly(":blobcat:"))
        #expect(!EmojiText.isEmojiOnly("👍 ok"))
        #expect(!EmojiText.isEmojiOnly("123"))
        #expect(!EmojiText.isEmojiOnly(String(repeating: "🔥", count: 11)))
        #expect(!EmojiText.isEmojiOnly("   "))
    }
}
