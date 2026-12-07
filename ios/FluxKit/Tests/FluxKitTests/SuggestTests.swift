import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

@Suite struct SuggestTests {
    @Test func whatAsksForSuggestions() {
        #expect(Suggest.trigger("hi @ma")?.kind == .mention)
        #expect(Suggest.trigger("hi @ma")?.query == "ma")
        #expect(Suggest.trigger("@")?.query == "")
        #expect(Suggest.trigger("mail@ma") == nil)
        #expect(Suggest.trigger("hi @ma ") == nil)
        #expect(Suggest.trigger("so :sm")?.kind == .emoji)
        #expect(Suggest.trigger("so :s") == nil)
        #expect(Suggest.trigger("note: x") == nil)
        #expect(Suggest.trigger(":+1")?.query == "+1")
        let text = "thanks @ma"
        let trigger = try! #require(Suggest.trigger(text))
        #expect(Suggest.complete(text, trigger, with: "@mara") == "thanks @mara ")
    }

    @Test func peopleWhoseNamesStartWithItComeFirst() {
        let members = ["sam", "mara", "alice", "malcolm", "tomas"].map {
            Member(userId: $0, serverId: "s", role: "member", username: $0, image: nil, joinedAt: nil)
        }
        #expect(Suggest.people("ma", among: members).map(\.username) == ["malcolm", "mara", "tomas"])
        #expect(Suggest.people("", among: members).count == 5)
        #expect(Suggest.people("x", among: members).isEmpty)
        #expect(Suggest.special("e").map(\.name) == ["everyone"])
        #expect(Suggest.special("").map(\.name) == ["everyone", "here"])
    }

    /// The app's catalog, ranked as the desktop's picker ranks the same data (the expected
    /// characters were worked out from @emoji-mart/data with the desktop's scoring).
    @Test func emojiSearchMatchesTheDesktop() throws {
        let file = URL(filePath: #filePath).deletingLastPathComponent()
            .appending(path: "../../../Flux/Resources/emoji.json").standardized
        let catalog = try JSONDecoder().decode(EmojiCatalog.self, from: Data(contentsOf: file))
        #expect(catalog.categories.map(\.name).first == "Smileys and people")
        #expect(catalog.entry("grinning")?.native == "😀")
        func top(_ query: String) -> String {
            catalog.search(query, custom: [], limit: 6).map(\.value).joined()
        }
        #expect(top("smi") == "😃😄🥰🥲😏😈")
        #expect(top("heart") == "❤️😍😻💗💓💟")
        #expect(top("fire") == "🔥🧑‍🚒🚒🎆🧨🧯")
        #expect(top(":thumbsup:") == "👍")
        #expect(top("+1") == "👍")
        // The community's emoji rank between an exact id and other ids.
        let blob = CustomEmoji(id: "e1", serverId: "s", name: "smiley_blob", attachmentId: "a", filename: "blob.png")
        let found = catalog.search("smiley", custom: [blob], limit: 2)
        #expect(found.map(\.value) == ["😃", ":smiley_blob:"])
    }
}
