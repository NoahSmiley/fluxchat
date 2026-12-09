import Foundation
import Testing
@testable import FluxProtocol

/// The server's contract with the phone (S1): what a real server sends, recorded by its own test
/// (`UPDATE_FIXTURES=1 cargo test -p flux-server --test contract_fixtures_test`), read as the phone
/// reads it. A change to the server that the phone can't read fails here, not on someone's phone.
@Suite struct ContractTests {
    static let folder = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "Fixtures/contract")

    static func data(_ name: String) throws -> Data {
        try Data(contentsOf: folder.appending(path: "\(name).json"))
    }

    /// The gateway events the phone acts on; any other must still decode, as `.other`.
    static let known: Set<String> = [
        "message", "message_edit", "message_delete", "message_embeds", "typing", "reaction_add", "reaction_remove",
        "presence", "profile_update", "voice_state", "server_updated", "member_joined", "member_left",
        "member_role_updated", "channel_update", "channel_created", "channel_deleted", "error", "read_state",
        "notification_settings", "message_pin", "poll_update", "poll_results", "stickers_changed",
        // Rooms are channels to the phone.
        "room_created", "room_deleted",
        // Threads: listed in the drawer, and the card under the message one started from.
        "thread_created", "thread_update",
    ]

    @Test func everyGatewayEventReads() throws {
        let files = try FileManager.default.contentsOfDirectory(atPath: Self.folder.path).filter { $0.hasPrefix("gateway-") }
        #expect(files.count > 20)
        for file in files {
            let text = try String(contentsOf: Self.folder.appending(path: file), encoding: .utf8)
            let object = try #require(try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
            let type = try #require(object["type"] as? String)
            let event = ServerEvent.decode(text)
            if Self.known.contains(type) {
                #expect(event != .other(type: type), "\(file) should read as \(type)")
            } else {
                #expect(event == .other(type: type), "\(file) is for later phases")
            }
        }
    }

    @Test func theNewEventsCarryWhatThePhoneNeeds() throws {
        let read = ServerEvent.decode(String(decoding: try Self.data("gateway-read_state"), as: UTF8.self))
        guard case let .readState(channelId, _, lastReadMessageId) = read else { Issue.record("not a read state"); return }
        #expect(!channelId.isEmpty && lastReadMessageId != nil)
        let settings = ServerEvent.decode(String(decoding: try Self.data("gateway-notification_settings"), as: UTF8.self))
        guard case .notificationSettings = settings else { Issue.record("not settings"); return }
        let nonce = ServerEvent.decode(String(decoding: try Self.data("gateway-message-nonce"), as: UTF8.self))
        guard case .message(let message) = nonce else { Issue.record("not a message"); return }
        #expect(message.content == "Shipping it")
        guard case .error = ServerEvent.decode(String(decoding: try Self.data("gateway-error-nonce"), as: UTF8.self)) else {
            Issue.record("not an error"); return
        }
        // Polls and forwards are read whole, not dropped as a shape the phone doesn't know.
        guard case .message(let poll) = ServerEvent.decode(String(decoding: try Self.data("gateway-message-poll"), as: UTF8.self)) else {
            Issue.record("not a message"); return
        }
        #expect(poll.poll.map { !$0.question.isEmpty && !$0.answers.isEmpty } == true)
        guard case .message(let forward) = ServerEvent.decode(String(decoding: try Self.data("gateway-message-forward"), as: UTF8.self)) else {
            Issue.record("not a message"); return
        }
        // The author by id; `told` only when the reader can't see where it was.
        #expect(forward.forward?.content == "First light on the new build, edited")
        #expect(forward.forward?.editedAt != nil)
        // A thread: its name, where it hangs, how many wrote in it and who did last.
        guard case .threadUpdate(let thread) = ServerEvent.decode(String(decoding: try Self.data("gateway-thread_update"), as: UTF8.self)) else {
            Issue.record("not a thread update"); return
        }
        #expect(thread.name == "First light" && thread.messageCount == 1 && !thread.archived)
        #expect(thread.starterMessageId != nil && thread.recentSenderIds.count == 1)
        // Who is in a room.
        guard case .voiceState(_, let participants) = ServerEvent.decode(String(decoding: try Self.data("gateway-voice_state"), as: UTF8.self)) else {
            Issue.record("not a voice state"); return
        }
        #expect(participants.map(\.username) == ["maya"])
    }

    @Test func everyAnswerThePhoneAsksForReads() throws {
        let decoder = JSONDecoder()
        _ = try decoder.decode([Server].self, from: Self.data("rest-servers"))
        _ = try decoder.decode([Channel].self, from: Self.data("rest-channels"))
        _ = try decoder.decode([Member].self, from: Self.data("rest-members"))
        _ = try decoder.decode([CustomEmoji].self, from: Self.data("rest-emojis"))
        _ = try decoder.decode(EmojiFavorites.self, from: Self.data("rest-emoji-favorites"))
        let page = try decoder.decode(MessagesPage.self, from: Self.data("rest-messages"))
        #expect(!page.items.isEmpty)
        let after = try decoder.decode(MessagesPage.self, from: Self.data("rest-messages-after"))
        #expect(after.items.first?.content == "Shipping it")
        // One message comes with its channel, its sender and its reactions.
        struct One: Decodable { let message: Message }
        _ = try decoder.decode(One.self, from: Self.data("rest-message"))
        let states = try decoder.decode([ReadState].self, from: Self.data("rest-read-states"))
        #expect(states.contains { $0.unread && $0.mentions == 1 })
        let fresh = try decoder.decode(StoredNotificationSettings.self, from: Self.data("rest-notification-settings-default"))
        #expect(!fresh.stored && fresh.settings == .defaults)
        let stored = try decoder.decode(StoredNotificationSettings.self, from: Self.data("rest-notification-settings"))
        #expect(stored.stored && stored.settings.mutedChannels.values.contains(4_102_444_800_000))
        _ = try decoder.decode(UploadedFile.self, from: Self.data("rest-upload"))
        _ = try decoder.decode(SSOLogin.self, from: Self.data("rest-sso-initiate"))
        // As APIClient.pollSignIn reads it: a status while waiting, then the user and the token.
        struct Poll: Decodable {
            let status: String?
            let user: User?
            let token: String?
        }
        let done = try decoder.decode(Poll.self, from: Self.data("rest-sso-poll"))
        #expect(done.user != nil && done.token != nil)
        #expect(try decoder.decode(Poll.self, from: Self.data("rest-sso-poll-pending")).status == "pending")
    }
}
