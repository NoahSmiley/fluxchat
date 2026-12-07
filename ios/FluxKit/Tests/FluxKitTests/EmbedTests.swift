import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

@Suite struct EmbedTests {
    /// A message as the server sends one with embeds (crates/server/src/embeds/model.rs), one of
    /// them from a newer server this app can't read.
    let json = #"""
    {"id":"m","channelId":"c","senderId":"s","content":"look https://youtu.be/x","createdAt":"2026-12-07T10:00:00Z",
     "embeds":[
      {"url":"https://youtu.be/x","kind":"video","provider":{"name":"YouTube"},"title":"A video",
       "thumbnail":{"id":"t1","url":"https://i.ytimg.com/x.jpg","width":1280,"height":720},
       "player":{"kind":"youtube","src":"https://www.youtube.com/embed/x","width":1280,"height":720}},
      {"url":"https://x.org/cat.png","kind":"image","images":[{"id":"i1","url":"https://x.org/cat.png","width":400,"height":300}]},
      {"kind":"hologram"},
      {"url":"https://x.org/page","kind":"link","description":"No title here"}
     ]}
    """#

    @Test func embedsDecodeAndOneTheAppCantReadIsDropped() throws {
        let message = try JSONDecoder().decode(Message.self, from: Data(json.utf8))
        #expect(message.embeds?.count == 3)
        #expect(message.embeds?.first?.player?.kind == "youtube")
        #expect(message.embeds?[1].images?.first?.width == 400)
    }

    @Test func layoutsFollowTheDesktop() throws {
        let embeds = try JSONDecoder().decode(Message.self, from: Data(json.utf8)).embeds ?? []
        guard case .card(let video) = EmbedLayout.layout(embeds[0]) else { Issue.record("not a card"); return }
        // A YouTube video's still stands in for its player; nothing else shows a picture.
        #expect(video.poster?.id == "t1")
        #expect(video.thumbnail == nil && video.images.isEmpty)
        #expect(EmbedLayout.layout(embeds[0])?.replacesLink == true)
        guard case .image(_, let media) = EmbedLayout.layout(embeds[1]) else { Issue.record("not an image"); return }
        #expect(media.id == "i1")
        // A card without a title can't stand in for its link.
        #expect(EmbedLayout.layout(embeds[2])?.replacesLink == false)
        #expect(EmbedLayout.layout(Embed(url: "javascript:alert(1)", kind: .link)) == nil)
        // A player from anywhere but its own host is dropped; the card stays.
        let stray = Embed(url: "https://youtu.be/x", kind: .video, title: "A video",
                          player: Embed.Player(kind: "youtube", src: "https://evil.example/embed/x", width: 640, height: 360))
        guard case .card(let card) = EmbedLayout.layout(stray) else { Issue.record("not a card"); return }
        #expect(card.player == nil)
    }

    @Test func aMessageThatIsOnlyALink() {
        #expect(Links.isOnlyLink(" https://x.org/a "))
        #expect(!Links.isOnlyLink("see https://x.org/a"))
        #expect(!Links.isOnlyLink("https://x.org/a."))
        #expect(!Links.isOnlyLink("<https://x.org/a>"))
    }

    /// The cases of src/lib/__tests__/links.test.ts, which are the server's `embeds::urls` cases:
    /// all three must pick the same links.
    @Test func linksThatEmbed() {
        #expect(Links.embedLinks("look https://a.example/x and http://b.example/y?z=1#f") == ["https://a.example/x", "http://b.example/y?z=1#f"])
        #expect(Links.embedLinks("see https://a.example/x.") == ["https://a.example/x"])
        #expect(Links.embedLinks("(see https://a.example/x)") == ["https://a.example/x"])
        #expect(Links.embedLinks("https://en.wikipedia.org/wiki/Rust_(programming_language)!") == ["https://en.wikipedia.org/wiki/Rust_(programming_language)"])
        #expect(Links.embedLinks("\"https://a.example/q?x=1\",") == ["https://a.example/q?x=1"])
        #expect(Links.embedLinks("<https://a.example/x>").isEmpty)
        #expect(Links.embedLinks("<https://a.example/x> but https://b.example/y") == ["https://b.example/y"])
        #expect(Links.embedLinks("<https://a.example/x") == ["https://a.example/x"])
        #expect(Links.embedLinks("https://a.example https://a.example") == ["https://a.example"])
        let many = (0..<8).map { "https://site\($0).example" }.joined(separator: " ")
        #expect(Links.embedLinks(many).count == Links.maxEmbeds)
        #expect(Links.embedLinks("https:// nothing").isEmpty)
        #expect(Links.embedLinks("ftp://a.example/file").isEmpty)
        #expect(Links.embedLinks("javascript:alert(1)").isEmpty)
        #expect(Links.find("a <https://x.example/p> b https://y.example.") == [
            Links.Found(url: "https://x.example/p", start: 3, end: 22, suppressed: true),
            Links.Found(url: "https://y.example", start: 26, end: 43, suppressed: false),
        ])
        // renderMessage.ts leaves code out before looking.
        #expect(Links.embedLinks("`https://a.example/code` ```\nhttps://a.example/fenced\n``` https://a.example/out") == ["https://a.example/out"])
    }

    @Test func embedPicturesComeThroughTheServersProxy() {
        let api = APIClient(baseURL: URL(string: "https://flux.athion.me")!)
        let media = Embed.Media(id: "abc", url: "https://x.org/a.png")
        #expect(api.embedMediaURL(media, width: 840).absoluteString == "https://flux.athion.me/api/embed-media/abc?w=840")
        #expect(api.embedMediaURL(media).absoluteString == "https://flux.athion.me/api/embed-media/abc")
    }

    @MainActor
    @Test func filesAloneCarryASingleSpace() async {
        let gateway = FakeGateway()
        let store = ChatStore(me: User(id: "me", username: "noah"), service: FakeService(), gateway: gateway)
        #expect(store.send("", to: "general", attachmentIds: ["f1"]))
        #expect(gateway.sent.last?.withoutNonce == .sendMessage(channelId: "general", content: " ", attachmentIds: ["f1"]))
        #expect(!store.send("", to: "general"))
    }
}

/// With the other live tests, one at a time: sign-ups at once meet SQLite's write lock.
extension LiveServerTests {
    @Test func aPictureUploadsWithItsSizeAndSearchFindsWords() async throws {
        let anonymous = APIClient(baseURL: liveServer!)
        let tag = String(UUID().uuidString.prefix(6)).lowercased()
        let signedIn = try await anonymous.signInLocally(username: "uploader\(tag)")
        let api = anonymous.signedIn(as: signedIn.token)

        // A 2 by 1 PNG.
        let png = Data([
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
            0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0xF4, 0x78, 0xD4,
            0xFA, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0xF8, 0xCF, 0xC0, 0xF0,
            0x1F, 0x00, 0x05, 0x00, 0x02, 0x01, 0xE2, 0xA3, 0xE3, 0x62, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
            0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ])
        let file = FileManager.default.temporaryDirectory.appending(path: "pixel-\(tag).png")
        try png.write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let progress = Progress()
        let uploaded = try await api.upload(file: file, filename: "pixel \"\(tag)\".png", contentType: "image/png") { share in
            progress.completedUnitCount = Int64(share * 100)
        }
        #expect(uploaded.width == 2 && uploaded.height == 1)
        #expect(uploaded.contentType == "image/png")
        #expect(progress.completedUnitCount == 100)

        // What was said can be searched for.
        let gateway = Gateway(url: api.gatewayURL, token: signedIn.token)
        gateway.start()
        defer { gateway.stop() }
        #expect(await eventually(5) { gateway.isConnected })
        let server = try #require(try await api.servers().first)
        let general = try #require(try await api.channels(serverId: server.id).first { $0.name == "general" })
        #expect(gateway.send(.sendMessage(channelId: general.id, content: "needle\(tag) in a haystack", attachmentIds: [uploaded.id])))
        var found: [Message] = []
        for _ in 0..<50 where found.isEmpty {
            found = try await api.search(serverId: server.id, text: "needle\(tag)")
            if found.isEmpty { try await Task.sleep(for: .milliseconds(100)) }
        }
        #expect(found.first?.content == "needle\(tag) in a haystack")
        #expect(found.first?.attachments.first?.id == uploaded.id)
    }
}
