import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

/// What happens to text inside the formatting (Content), the links that keep embeds, stickers,
/// and newer events; the formatting itself is MarkdownTests'.
@Suite struct ContentTests {
    @Test func linksFollowTheDesktopsTrimming() {
        #expect(Links.trim("https://x.org/a.") == "https://x.org/a")
        #expect(Links.trim("https://x.org/a)") == "https://x.org/a")
        #expect(Links.trim("https://x.org/(a)") == "https://x.org/(a)")
        #expect(Links.trim("https://x.org/a\"*_~") == "https://x.org/a")
        #expect(!Links.parses("https://"))
        #expect(!Links.parses("ftp://x.org"))
    }

    /// renderMessageContent's pieces: links (a `<url>` without its brackets), mentions of members
    /// and @everyone/@here wherever an @name is, and the community's emoji.
    @Test func textBecomesLinksMentionsAndEmoji() {
        let runs = Content.runs("see https://a.example and <https://b.example> @maya @everyone mail@maya @nobody :blob: :nope:",
                                memberNames: ["maya"], customEmoji: ["blob"])
        #expect(runs == [
            .text("see "), .link("https://a.example"), .text(" and "), .link("https://b.example"), .text(" "),
            .mention("maya"), .text(" "), .mention("everyone"), .text(" mail"), .mention("maya"), .text(" @nobody "),
            .customEmoji("blob"), .text(" :nope:"),
        ])
    }

    /// Only links anyone can see keep embeds: not one in a spoiler, nor a masked link written
    /// `[text](<url>)`. A masked link counts as typed and as the server trims it.
    @Test func linksInSpoilersDontEmbed() {
        let blocks = Markdown.parse("a https://a.example ||https://hidden.example|| [x](https://masked.example.) [y](<https://quiet.example>) `https://code.example`")
        #expect(Content.visibleLinks(blocks) == ["https://a.example", "https://masked.example.", "https://masked.example"])
    }

    @Test func aStickerIsItsTokenAlone() {
        #expect(Stickers.id(of: "<sticker:abc-123>") == "abc-123")
        #expect(Stickers.id(of: "<sticker:abc-123> hi") == nil)
        #expect(Stickers.id(of: "<sticker:>") == nil)
        #expect(Stickers.id(of: "<sticker:a_b>") == nil)
        #expect(Replies.snippet(of: "<sticker:abc-123>") == "Sticker")
    }

    /// A newer server's events are ignored, never fatal; the ones the phone knows are read.
    @Test func eventsThePhoneDoesntKnowAreIgnored() {
        // A thread the phone can't read whole is ignored rather than half-read.
        #expect(ServerEvent.decode(#"{"type":"thread_created","thread":{"id":"t"}}"#) == .other(type: "thread_created"))
        #expect(ServerEvent.decode(#"{"type":"thread_deleted","threadId":"t","parentChannelId":"c","serverId":"s","starterMessageId":null}"#)
            == .threadDeleted(threadId: "t", parentChannelId: "c", starterMessageId: nil))
        #expect(ServerEvent.decode(#"{"type":"audit_log_entry"}"#) == .other(type: "audit_log_entry"))
        #expect(ServerEvent.decode(#"{"type":"poll_results","messageId":"m","channelId":"c","voterCount":2,"results":[{"count":2,"voterIds":["a","b"]}],"ended":true}"#)
            == .pollResults(messageId: "m", channelId: "c", voterCount: 2, results: [Poll.Tally(count: 2, voterIds: ["a", "b"])], ended: true))
        #expect(ServerEvent.decode(#"{"type":"message_pin","messageId":"m","channelId":"c","pinnedAt":"2026-12-07T10:00:00Z","pinnedBy":"u"}"#)
            == .messagePin(messageId: "m", channelId: "c", pinnedAt: "2026-12-07T10:00:00Z", pinnedBy: "u"))
        #expect(ServerEvent.decode(#"{"type":"poll_update","messageId":"m","channelId":"c","voterCount":1,"voted":false}"#)
            == .pollUpdate(messageId: "m", channelId: "c", voterCount: 1, voted: false))
        #expect(ServerEvent.decode(#"{"type":"member_nickname_updated","serverId":"s","userId":"u","nickname":null}"#)
            == .memberNicknameUpdated(serverId: "s", userId: "u", nickname: nil))
    }

    /// A forward or a poll is read; one whose shape has changed loses only that part.
    @Test func newerMessagePartsAreReadLeniently() throws {
        let forwarded = #"""
        {"id":"m","channelId":"c","senderId":"s","content":"","createdAt":"2026-12-07T10:00:00Z",
         "forward":{"messageId":"o","channelId":"c2","authorId":"a","content":"the plan","createdAt":"2026-12-06T10:00:00Z",
                    "attachments":[{"id":"f","filename":"plan.pdf","contentType":"application/pdf","size":10}],
                    "told":{"authorName":"maya","place":"#ops"}},
         "poll":{"question":"Lunch?","answers":["Tacos","Ramen"],"multi":false,"endsAt":"2026-12-08T10:00:00Z","ended":false,"voterCount":0}}
        """#
        let message = try JSONDecoder().decode(Message.self, from: Data(forwarded.utf8))
        #expect(message.forward?.told == Forward.Told(authorName: "maya", place: "#ops"))
        #expect(message.forward?.attachments.first?.attachment.filename == "plan.pdf")
        #expect(message.poll?.answers == ["Tacos", "Ramen"])
        let odd = #"{"id":"m","channelId":"c","senderId":"s","content":"hi","createdAt":"2026-12-07T10:00:00Z","poll":{"question":7}}"#
        let kept = try JSONDecoder().decode(Message.self, from: Data(odd.utf8))
        #expect(kept.content == "hi" && kept.poll == nil)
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
        // The quote reads as plain text: marks gone, spoilers kept hidden.
        #expect(Replies.parse("> @maya: **so** ||he dies||\nok").reply?.text == "so Spoiler")
    }

    @Test func composingDefusesTheQuotesMentions() {
        let original = "> @tim: older\n@everyone the ```swift\nbuild``` is   green and long enough"
        let reply = Replies.compose(author: "maya", original: original, body: "on it", ping: true)
        #expect(reply == "> @maya: @\u{2060}everyone the build is green and long enough\non it")
        #expect(Replies.compose(author: "maya", original: "", body: "nice", ping: false) == "> maya: Attachment\nnice")
        // Read back, the reply names its author and doesn't mention everyone.
        #expect(Replies.parse(reply).reply?.author == "maya")
        #expect(!Mentions.mentions(Replies.parse(reply).reply!.text, "noah"))
        // A spoiler stays hidden in the quote, and text that would read as marks is escaped.
        #expect(Replies.compose(author: "tim", original: "it ends ||badly||", body: "no!", ping: false) == "> tim: it ends Spoiler\nno!")
        #expect(Replies.compose(author: "tim", original: #"a \*\*b\*\*"#, body: "x", ping: false) == #"> tim: a \*\*b\*\*"# + "\nx")
    }

    @Test func snippetsAreOneShortLine() {
        let long = String(repeating: "word ", count: 40)
        let snippet = Replies.snippet(of: long)
        #expect(snippet.count == 120)
        #expect(snippet.last == "…")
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
    }
}
