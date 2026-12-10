import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

/// The picker's sections and recents by the desktop's rules (src/components/emojiPickerData.ts),
/// over a catalog of three emoji in two categories.
@Suite struct EmojiPickerTests {
    let catalog = EmojiCatalog(
        categories: [
            .init(id: "people", name: "Smileys and people", emojis: ["grinning", "joy"]),
            .init(id: "foods", name: "Food and drink", emojis: ["taco"]),
        ],
        entries: [
            .init(id: "grinning", name: "Grinning Face", native: "😀", keywords: ["smile"]),
            .init(id: "joy", name: "Face with Tears of Joy", native: "😂", keywords: ["laugh"]),
            .init(id: "taco", name: "Taco", native: "🌮", keywords: ["mexican"]),
        ]
    )

    func emoji(_ id: String, _ name: String, by uploader: String, _ username: String) -> CustomEmoji {
        CustomEmoji(id: id, serverId: "s", name: name, attachmentId: "a-\(id)", filename: "\(name).png",
                    uploaderId: uploader, uploaderUsername: username, uploaderImage: "https://flux.test/\(uploader).png")
    }

    /// Recently used, Favorites, the categories, then the community's emoji by who added them,
    /// yours first; what can't be shown is left out.
    @Test func sectionsComeInTheDesktopsOrder() {
        let custom = [
            emoji("e1", "blob", by: "maya", "maya"), emoji("e2", "party", by: "me", "noah"),
            emoji("e3", "wave", by: "maya", "maya"), emoji("e4", "cat", by: "sam", "sam"),
        ]
        let sections = EmojiSections.browse(catalog: catalog, custom: custom, favorites: ["😂", "🦄"],
                                            favoriteCustomIds: ["e3", "gone"], recents: ["🌮", ":blob:", ":gone:", "words"], me: "me")
        #expect(sections.map(\.id) == ["recent", "favorites", "people", "foods", "custom-me", "custom-maya", "custom-sam"])
        #expect(sections.map(\.title) == ["Recently used", "Favorites", "Smileys and people", "Food and drink",
                                          "Your emoji", "maya's emoji", "sam's emoji"])
        #expect(sections[0].cells.map(\.value) == ["🌮", ":blob:"])
        #expect(sections[1].cells.map(\.value) == ["😂", ":wave:"])
        #expect(sections[2].cells.map(\.name) == ["Grinning face", "Face with tears of joy"])
        #expect(sections[2].cells.map(\.shortcode) == [":grinning:", ":joy:"])
        #expect(sections[5].cells.map(\.value) == [":blob:", ":wave:"])
        #expect(sections[4].uploader == .init(name: "noah", image: "https://flux.test/me.png"))
        #expect(sections[5].uploader == .init(name: "maya", image: "https://flux.test/maya.png"))
        #expect(sections.prefix(4).allSatisfy { $0.uploader == nil })
        // The same emoji in two sections is a cell of each.
        #expect(sections[0].cells[0].id == sections[3].cells[0].id)
    }

    /// Over the app's own data (Resources/emoji.json), the categories are the desktop's, by its
    /// ids (which pick the jump bar's icons) and its names (emojiPickerData.ts CATEGORY_NAMES).
    @Test func theAppsCatalogHasTheDesktopsCategories() throws {
        let file = URL(filePath: #filePath).deletingLastPathComponent()
            .appending(path: "../../../Flux/Resources/emoji.json").standardized
        let bundled = try JSONDecoder().decode(EmojiCatalog.self, from: Data(contentsOf: file))
        let sections = EmojiSections.browse(catalog: bundled, custom: [], favorites: ["👍", "x"], favoriteCustomIds: [],
                                            recents: ["🔥"], me: "me")
        #expect(sections.map(\.id) == ["recent", "favorites", "people", "nature", "foods", "activity", "places", "objects", "symbols", "flags"])
        #expect(sections.dropFirst(2).map(\.title) == ["Smileys and people", "Animals and nature", "Food and drink", "Activities",
                                                       "Travel and places", "Objects", "Symbols", "Flags"])
        #expect(sections[0].cells.map(\.shortcode) == [":fire:"])
        #expect(sections[1].cells.map(\.name) == ["Thumbs up"])
        #expect(sections[1].cells.map(\.shortcode) == [":+1:"])
        #expect(sections[2].cells.first?.name == "Grinning face")
    }

    /// With nothing picked yet there is no Recently used; Favorites stays, saying how to fill it.
    @Test func anEmptyFavoritesSaysHowToAddOne() {
        let sections = EmojiSections.browse(catalog: catalog, custom: [], favorites: [], favoriteCustomIds: [], recents: [], me: "me")
        #expect(sections.map(\.id) == ["favorites", "people", "foods"])
        #expect(sections[0].cells.isEmpty)
        #expect(sections[0].empty == "Press and hold an emoji to add it here")
    }

    /// A list without uploader ids (an older server's) still groups by name, and none of it is
    /// called yours.
    @Test func anOlderServersEmojiGroupByName() {
        let custom = [
            CustomEmoji(id: "e1", serverId: "s", name: "blob", attachmentId: "a", filename: "blob.png", uploaderUsername: "noah"),
            CustomEmoji(id: "e2", serverId: "s", name: "wave", attachmentId: "b", filename: "wave.png", uploaderUsername: "noah"),
            CustomEmoji(id: "e3", serverId: "s", name: "cat", attachmentId: "c", filename: "cat.png"),
        ]
        let sections = EmojiSections.browse(catalog: catalog, custom: custom, favorites: [], favoriteCustomIds: [], recents: [], me: "me")
        #expect(sections.suffix(2).map(\.id) == ["custom-noah", "custom-"])
        #expect(sections.suffix(2).map(\.title) == ["noah's emoji", "Unknown's emoji"])
        #expect(sections.suffix(2).first?.cells.count == 2)
    }

    /// A search is one section, Results, ranked as the desktop ranks; no match leaves it empty.
    @Test func aSearchIsOneSectionOfResults() {
        let custom = [emoji("e1", "blob", by: "maya", "maya")]
        let found = EmojiSections.search("taco", catalog: catalog, custom: custom)
        #expect(found.map(\.id) == ["results"])
        #expect(found.map(\.title) == ["Results"])
        #expect(found[0].cells.map(\.value) == ["🌮"])
        #expect(EmojiSections.search(":bl", catalog: catalog, custom: custom)[0].cells.map(\.value) == [":blob:"])
        #expect(EmojiSections.search("zzz", catalog: catalog, custom: custom)[0].cells.isEmpty)
    }

    /// Recents are kept newest first, each once, the newest twenty, under the desktop's key.
    @Test func recentsKeepTheNewestTwenty() throws {
        let suite = "flux-emoji-recents-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        #expect(EmojiRecents.key == "flux-emoji-recent")
        #expect(EmojiRecents.load(from: defaults).isEmpty)
        for i in 0..<25 { EmojiRecents.record("e\(i)", in: defaults) }
        let kept = EmojiRecents.load(from: defaults)
        #expect(kept.count == 20)
        #expect(kept.first == "e24")
        #expect(kept.last == "e5")
        EmojiRecents.record("e10", in: defaults)
        let again = EmojiRecents.load(from: defaults)
        #expect(again.first == "e10")
        #expect(again.count == 20)
        #expect(Set(again).count == 20)
    }
}

/// The picker's state in the chat store: the favorites as the server keeps them, and whether the
/// stickers loaded (chat/stickers/StickerTab.tsx).
@MainActor
@Suite struct PickerStoreTests {
    func store(_ service: PickerService) async -> ChatStore {
        let store = ChatStore(me: User(id: "me", username: "noah"), service: service, gateway: FakeGateway())
        await store.load()
        return store
    }

    @Test func stickersSayWhenTheyCouldntLoadAndLoadAgain() async {
        let service = PickerService()
        service.failStickers = true
        let store = ChatStore(me: User(id: "me", username: "noah"), service: service, gateway: FakeGateway())
        #expect(store.stickersState == .loading)
        await store.load()
        #expect(store.stickersState == .failed("Couldn't load stickers."))
        #expect(store.stickerList.isEmpty)

        service.failStickers = false
        await store.loadStickers()
        #expect(store.stickersState == .loaded)
        #expect(store.stickerList.map(\.id) == ["st1"])

        // A set already here stays when a reload fails.
        service.failStickers = true
        await store.loadStickers()
        #expect(store.stickersState == .loaded)
        #expect(store.stickerList.map(\.id) == ["st1"])
    }

    /// A load asked for while one is on its way (the set changed meanwhile) runs once more after it.
    @Test func aChangeWhileTheStickersLoadLoadsThemAgain() async {
        let service = PickerService()
        let store = await store(service)
        #expect(service.stickerCalls == 1)
        service.hold()
        let first = Task { await store.loadStickers() }
        #expect(await eventually { service.stickerCalls == 2 })
        await store.loadStickers()
        #expect(service.stickerCalls == 2)
        service.release()
        await first.value
        #expect(service.stickerCalls == 3)
        #expect(store.stickersState == .loaded)
    }

    @Test func favoritesChangeOnceTheServerHasThem() async throws {
        let service = PickerService()
        let store = await store(service)
        #expect(store.favoriteEmoji == ["🎉"])
        #expect(store.favoriteCustomEmoji == ["e1"])

        let joy = EmojiCatalog.Found.standard(id: "joy", name: "Face with Tears of Joy", native: "😂")
        try await store.setFavorite(joy, true)
        #expect(store.favoriteEmoji == ["😂", "🎉"])
        #expect(store.isFavorite(joy))
        try await store.setFavorite(.standard(id: "tada", name: "Party Popper", native: "🎉"), false)
        #expect(store.favoriteEmoji == ["😂"])

        let blob = EmojiCatalog.Found.custom(CustomEmoji(id: "e2", serverId: "s", name: "blob", attachmentId: "a", filename: "blob.png"))
        #expect(!store.isFavorite(blob))
        try await store.setFavorite(blob, true)
        #expect(store.favoriteCustomEmoji == ["e2", "e1"])
        #expect(store.isFavorite(blob))
        #expect(service.sent == ["+😂", "-🎉", "+e2"])

        service.refuse = true
        let taco = EmojiCatalog.Found.standard(id: "taco", name: "Taco", native: "🌮")
        await #expect(throws: PickerService.Refused.self) { try await store.setFavorite(taco, true) }
        #expect(store.favoriteEmoji == ["😂"])

        // The picker asks again as it opens; a failure keeps what is here.
        service.favorites = EmojiFavorites(standard: ["🌮"], customIds: [])
        await store.loadEmojiFavorites()
        #expect(store.favoriteEmoji == ["😂"])
        #expect(store.favoriteCustomEmoji == ["e2", "e1"])
        service.refuse = false
        await store.loadEmojiFavorites()
        #expect(store.favoriteEmoji == ["🌮"])
        #expect(store.favoriteCustomEmoji.isEmpty)
    }
}

/// The emoji routes as APIClient sends them, against what the desktop sends (src/lib/api/index.ts)
/// and the server reads (crates/server/src/routes/emojis.rs).
@Suite struct EmojiRoutesTests {
    let server = StubServer()

    @Test func favorites() async throws {
        server.answer(204, "")
        try await server.api.setStandardEmojiFavorite("😂", favorite: true)
        try server.expect("POST", "/api/me/emoji-favorites/standard", body: #"{"emoji":"😂"}"#)
        try await server.api.setStandardEmojiFavorite("😂", favorite: false)
        try server.expect("DELETE", "/api/me/emoji-favorites/standard", body: #"{"emoji":"😂"}"#)
        try await server.api.setCustomEmojiFavorite("e 1", favorite: true)
        try server.expect("POST", "/api/me/emoji-favorites/custom/e%201")
        try await server.api.setCustomEmojiFavorite("e1", favorite: false)
        try server.expect("DELETE", "/api/me/emoji-favorites/custom/e1")
    }

    /// The list says who added each one, which the picker groups by.
    @Test func theListSaysWhoAddedEach() async throws {
        server.answer(200, """
            [{"id":"e1","serverId":"s","name":"blob","attachmentId":"a","filename":"blob.png","uploaderId":"u1",
              "uploaderUsername":"maya","uploaderImage":"https://flux.test/u1.png","createdAt":"2026-12-01T00:00:00Z"},
             {"id":"e2","serverId":"s","name":"wave","attachmentId":"b","filename":"wave.png","uploaderId":"u2",
              "uploaderUsername":"Unknown","uploaderImage":null,"createdAt":"2026-12-02T00:00:00Z"}]
            """)
        let list = try await server.api.customEmojis(serverId: "s")
        try server.expect("GET", "/api/servers/s/emojis")
        #expect(list.map(\.uploaderId) == ["u1", "u2"])
        #expect(list.map(\.uploaderUsername) == ["maya", "Unknown"])
        #expect(list.map(\.uploaderImage) == ["https://flux.test/u1.png", nil])
    }
}

/// The server for the picker: favorites it keeps (or refuses), and stickers it can fail to send.
final class PickerService: ChatService, @unchecked Sendable {
    struct Refused: Error {}

    private let base = FakeService()
    var favorites = EmojiFavorites(standard: ["🎉"], customIds: ["e1"])
    var refuse = false
    var failStickers = false
    /// Each favorite change as it arrived: "+" or "-", then the character or the id.
    private(set) var sent: [String] = []

    func servers() async throws -> [Server] { try await base.servers() }
    func channels(serverId: String) async throws -> [Channel] { try await base.channels(serverId: serverId) }
    func members(serverId: String) async throws -> [Member] { try await base.members(serverId: serverId) }
    func customEmojis(serverId: String) async throws -> [CustomEmoji] { [] }
    func messages(channelId: String, before cursor: String?) async throws -> MessagesPage {
        try await base.messages(channelId: channelId, before: cursor)
    }

    func emojiFavorites() async throws -> EmojiFavorites {
        if refuse { throw Refused() }
        return favorites
    }

    func setStandardEmojiFavorite(_ emoji: String, favorite: Bool) async throws {
        if refuse { throw Refused() }
        sent.append((favorite ? "+" : "-") + emoji)
    }

    func setCustomEmojiFavorite(_ id: String, favorite: Bool) async throws {
        if refuse { throw Refused() }
        sent.append((favorite ? "+" : "-") + id)
    }

    private let lock = NSLock()
    private var held: [CheckedContinuation<Void, Never>]?
    private var calls = 0
    var stickerCalls: Int { lock.withLock { calls } }

    /// Holds sticker requests until `release()`.
    func hold() { lock.withLock { held = [] } }

    func release() {
        let waiting = lock.withLock { () -> [CheckedContinuation<Void, Never>] in
            let waiting = held ?? []
            held = nil
            return waiting
        }
        for continuation in waiting { continuation.resume() }
    }

    func stickers(serverId: String) async throws -> [Sticker] {
        let mustWait = lock.withLock { () -> Bool in
            calls += 1
            return held != nil
        }
        if mustWait {
            await withCheckedContinuation { continuation in
                let stillHeld = lock.withLock { () -> Bool in
                    guard held != nil else { return false }
                    held?.append(continuation)
                    return true
                }
                if !stillHeld { continuation.resume() }
            }
        }
        if failStickers { throw Refused() }
        return [Sticker(id: "st1", name: "wave", attachmentId: "a", filename: "wave.png", contentType: "image/png", width: 160, height: 160)]
    }
}
