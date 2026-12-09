import Foundation
import Testing
@testable import FluxProtocol

/// Everything here was recorded from a real server (ios/scripts/record-fixtures.mjs).
func fixture(_ path: String) throws -> Data {
    let url = try #require(Bundle.module.url(forResource: "Fixtures/\(path)", withExtension: nil))
    return try Data(contentsOf: url)
}

func fixtureText(_ path: String) throws -> String {
    String(decoding: try fixture(path), as: UTF8.self)
}

@Suite struct RESTAnswers {
    let decoder = JSONDecoder()

    @Test func signInAndSession() throws {
        let signedIn = try decoder.decode(SignedIn.self, from: fixture("rest/test-signup.json"))
        #expect(signedIn.user.username == "maya")
        #expect(!signedIn.token.isEmpty)
        struct Envelope: Decodable { let user: User }
        let session = try decoder.decode(Envelope.self, from: fixture("rest/get-session.json"))
        #expect(session.user.id == signedIn.user.id)
        #expect(session.user.status == "online")
    }

    @Test func communityChannelsAndMembers() throws {
        let servers = try decoder.decode([Server].self, from: fixture("rest/servers.json"))
        #expect(servers.first?.role == "owner")
        let channels = try decoder.decode([Channel].self, from: fixture("rest/channels.json"))
        // SQLite's 0 and 1 arrive as numbers.
        #expect(channels.first { $0.name == "Room 1" }?.isRoom == true)
        #expect(channels.first { $0.name == "general" }?.isRoom == false)
        #expect(channels.first { $0.name == "projects" }?.type == .category)
        #expect(channels.first { $0.name == "builds" }?.parentId == channels.first { $0.name == "projects" }?.id)
        let members = try decoder.decode([Member].self, from: fixture("rest/members.json"))
        #expect(Set(members.map(\.username)) == ["maya", "tim"])
    }

    @Test func aHistoryPageWithAttachmentsAndReactions() throws {
        let page = try decoder.decode(MessagesPage.self, from: fixture("rest/messages.json"))
        #expect(page.items.map(\.content) == ["First light on the new build, edited", "With a picture"])
        #expect(page.items[0].editedAt != nil)
        #expect(page.items[0].attachments.isEmpty)
        let photo = try #require(page.items[1].attachments.first)
        #expect(photo.isImage && photo.width == 2 && photo.height == 1)
        #expect(page.reactions.map(\.emoji) == ["🔥"])
        #expect(!page.hasMore)
    }

    @Test func emoji() throws {
        let favorites = try decoder.decode(EmojiFavorites.self, from: fixture("rest/emoji-favorites.json"))
        #expect(favorites.standard.isEmpty)
        #expect(try decoder.decode([CustomEmoji].self, from: fixture("rest/emojis.json")).isEmpty)
    }
}

@Suite struct GatewayFrames {
    @Test func everyRecordedFrameIsUnderstood() throws {
        let directory = try #require(Bundle.module.url(forResource: "Fixtures/gateway", withExtension: nil))
        let files = try FileManager.default.contentsOfDirectory(atPath: directory.path).filter { $0.hasSuffix(".json") }
        #expect(files.count >= 13)
        for file in files {
            let event = ServerEvent.decode(try fixtureText("gateway/\(file)"))
            if case .other(let type) = event { Issue.record("\(file) decoded as unknown \(type)") }
        }
    }

    @Test func aMessageTakesItsAttachments() throws {
        guard case .message(let message) = ServerEvent.decode(try fixtureText("gateway/message-with-attachment.json")) else {
            Issue.record("not a message")
            return
        }
        #expect(message.content == "With a picture")
        #expect(message.attachments.map(\.filename) == ["pixel.png"])
    }

    @Test func reactionsTypingPresenceAndErrors() throws {
        #expect(ServerEvent.decode(try fixtureText("gateway/error.json")) == .error("Message too long"))
        guard case .reactionAdd(let added) = ServerEvent.decode(try fixtureText("gateway/reaction_add.json")) else {
            Issue.record("not a reaction")
            return
        }
        #expect(added.emoji == "👍")
        guard case .presence(_, let status) = ServerEvent.decode(try fixtureText("gateway/presence-dnd.json")) else {
            Issue.record("not presence")
            return
        }
        #expect(status == "dnd")
        guard case .typing(_, _, let active) = ServerEvent.decode(try fixtureText("gateway/typing.json")) else {
            Issue.record("not typing")
            return
        }
        #expect(active)
    }

    @Test func channelsComeAndGo() throws {
        guard case .channelCreated(let channel) = ServerEvent.decode(try fixtureText("gateway/room_created.json")) else {
            Issue.record("not a new channel")
            return
        }
        #expect(channel.name == "lounge" && channel.type == .text)
        guard case .channelUpdate(let id, let name) = ServerEvent.decode(try fixtureText("gateway/channel_update.json")) else {
            Issue.record("not a rename")
            return
        }
        #expect(id == channel.id && name == "lounge-2")
        #expect(ServerEvent.decode(try fixtureText("gateway/room_deleted.json")) == .channelDeleted(channelId: channel.id, serverId: channel.serverId))
    }

    @Test func framesThisAppDoesntUseStayUnknown() {
        #expect(ServerEvent.decode(#"{"type":"activity_update","userId":"u","activity":null}"#) == .other(type: "activity_update"))
        #expect(ServerEvent.decode(#"{"type":"message","message":42}"#) == .other(type: "message"))
        #expect(ServerEvent.decode("not json") == .other(type: "unreadable"))
    }

    @Test func profileUpdatesTellARemovedPictureFromAnUnchangedOne() {
        #expect(ServerEvent.decode(#"{"type":"profile_update","userId":"u","username":"m"}"#) == .profileUpdate(userId: "u", username: "m", image: nil))
        #expect(ServerEvent.decode(#"{"type":"profile_update","userId":"u","image":null}"#) == .profileUpdate(userId: "u", username: nil, image: .some(nil)))
    }
}

@Suite struct ClientFrames {
    @Test func encodedAsTheServerReadsThem() throws {
        #expect(try ClientEvent.sendMessage(channelId: "c", content: "hi").json() == #"{"channelId":"c","content":"hi","type":"send_message"}"#)
        #expect(try ClientEvent.sendMessage(channelId: "c", content: "a/b", attachmentIds: ["f"]).json()
            == #"{"attachmentIds":["f"],"channelId":"c","content":"a/b","type":"send_message"}"#)
        #expect(try ClientEvent.addReaction(messageId: "m", emoji: "👍").json() == #"{"emoji":"👍","messageId":"m","type":"add_reaction"}"#)
        #expect(try ClientEvent.removeReaction(messageId: "m", emoji: "👍").json() == #"{"emoji":"👍","messageId":"m","type":"remove_reaction"}"#)
        #expect(try ClientEvent.joinChannel(channelId: "c").json() == #"{"channelId":"c","type":"join_channel"}"#)
        #expect(try ClientEvent.ping.json() == #"{"type":"ping"}"#)
    }

    @Test func theGatewayIsOnTheSameHost() {
        #expect(APIClient(baseURL: URL(string: "https://flux.athion.me")!).gatewayURL.absoluteString == "wss://flux.athion.me/gateway")
        #expect(APIClient(baseURL: URL(string: "http://127.0.0.1:5250/")!).gatewayURL.absoluteString == "ws://127.0.0.1:5250/gateway")
    }
}

@Suite struct ServerTimes {
    @Test func readsWhatChronoWrites() throws {
        let micro = try #require(Timestamp.parse("2026-12-07T17:31:45.094194+00:00"))
        #expect(abs(micro.timeIntervalSince1970 - 1_796_664_705.094194) < 0.000_01)
        let nano = try #require(Timestamp.parse("2026-12-07T17:31:45.094194123+00:00"))
        #expect(abs(nano.timeIntervalSince(micro)) < 0.000_001)
        #expect(Timestamp.parse("2026-12-07T17:31:45Z")?.timeIntervalSince1970 == 1_796_664_705)
        #expect(Timestamp.parse("2026-12-07T11:31:45-06:00")?.timeIntervalSince1970 == 1_796_664_705)
        #expect(Timestamp.parse("2024-02-29T00:00:00Z")?.timeIntervalSince1970 == 1_709_164_800)
        #expect(Timestamp.parse("1969-12-31T23:59:59Z")?.timeIntervalSince1970 == -1)
    }

    @Test func refusesWhatIsntATime() {
        for text in ["", "2026-12-07", "2026-12-07T17:31:45", "2026-13-07T17:31:45Z", "2026-12-07T17:31:45+0000", "2026-12-07T17:31:45Zjunk"] {
            #expect(Timestamp.parse(text) == nil, "\(text)")
        }
    }
}
