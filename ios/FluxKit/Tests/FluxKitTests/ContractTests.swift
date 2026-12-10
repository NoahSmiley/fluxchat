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
        // Calls: the encryption's relay, who comes and goes, and the room rules.
        "e2ee_create", "e2ee_proposals", "e2ee_commit", "e2ee_welcome", "e2ee_execute", "voice_join_leave",
        "room_knock_accepted", "room_force_move", "room_lock_toggled",
        // You and server settings: nicknames.
        "member_nickname_updated",
        // Direct messages, and their keys changing (the key events have no fixtures yet).
        "dm_message", "dm_key_changed", "dm_key_backup_changed", "dm_key_share",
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

    /// A call as the server relays it (docs/E2EE.md, "Messages"), read as CallE2EE needs it.
    @Test func theCallEventsCarryWhatThePhoneNeeds() throws {
        func voice(_ name: String) throws -> VoiceEvent {
            guard case .voice(let event) = ServerEvent.decode(String(decoding: try Self.data(name), as: UTF8.self)) else {
                Issue.record("\(name) is not a call event")
                throw Unread()
            }
            return event
        }
        let room = "00000000-0000-4000-8000-000000000007"
        #expect(try voice("gateway-e2ee_create") == .e2eeCreate(channelId: room))
        guard case let .e2eeProposals(channel, epoch, add, remove) = try voice("gateway-e2ee_proposals") else { throw Unread() }
        #expect(channel == room && epoch == 0 && remove.isEmpty)
        #expect(add.count == 1 && Data(base64Encoded: add[0].keyPackage) != nil && !add[0].userId.isEmpty)
        #expect(try voice("gateway-e2ee_commit") == .e2eeCommit(channelId: room, epoch: 1, commit: "Y29tbWl0LTE="))
        #expect(try voice("gateway-e2ee_welcome") == .e2eeWelcome(channelId: room, epoch: 1, welcome: "d2VsY29tZS0x"))
        #expect(try voice("gateway-e2ee_execute") == .e2eeExecute(channelId: room, epoch: 1))
        guard case let .joinLeave(_, userId, username, action, _) = try voice("gateway-voice_join_leave-leave") else { throw Unread() }
        #expect(!userId.isEmpty && username == "maya" && action == "leave")
        #expect(try voice("gateway-room_knock_accepted") == .knockAccepted(channelId: room))
        guard case let .forceMove(target, name) = try voice("gateway-room_force_move") else { throw Unread() }
        #expect(!target.isEmpty && name == "stage")
        #expect(try voice("gateway-room_lock_toggled") == .lockToggled(channelId: room, isLocked: true))
        let token = try JSONDecoder().decode(VoiceToken.self, from: Self.data("rest-voice-token"))
        #expect(token.url == "ws://localhost:7880" && !token.token.isEmpty)
        // Who is in the call, with a moderator's mute and deafen when there is one.
        let moderated = #"{"type":"voice_state","channelId":"c","participants":[{"userId":"u","username":"ana","serverMuted":true}]}"#
        guard case .voiceState(_, let people) = ServerEvent.decode(moderated) else { throw Unread() }
        #expect(people == [VoiceParticipant(userId: "u", username: "ana", serverMuted: true)])
    }

    /// What the phone sends for a call, as the server reads it (crates/server/src/ws/events.rs).
    @Test func theCallsMessagesAreTheServers() throws {
        #expect(try ClientEvent.voiceJoin(channelId: "c").json() == #"{"action":"join","channelId":"c","e2ee":1,"type":"voice_state_update"}"#)
        #expect(try ClientEvent.voiceJoin(channelId: "c", resume: true).json()
            == #"{"action":"join","channelId":"c","e2ee":1,"resume":true,"type":"voice_state_update"}"#)
        #expect(try ClientEvent.voiceLeave(channelId: "c").json() == #"{"action":"leave","channelId":"c","type":"voice_state_update"}"#)
        #expect(try ClientEvent.roomKnock(channelId: "c").json() == #"{"channelId":"c","type":"room_knock"}"#)
        #expect(try ClientEvent.e2eeKeyPackage(channelId: "c", keyPackage: "a2s=").json() == #"{"channelId":"c","keyPackage":"a2s=","type":"e2ee_key_package"}"#)
        #expect(try ClientEvent.e2eeCommit(channelId: "c", epoch: 3, commit: "Yw==", welcome: nil).json()
            == #"{"channelId":"c","commit":"Yw==","epoch":3,"type":"e2ee_commit"}"#)
        #expect(try ClientEvent.e2eeCommit(channelId: "c", epoch: 3, commit: "Yw==", welcome: "dw==").json()
            == #"{"channelId":"c","commit":"Yw==","epoch":3,"type":"e2ee_commit","welcome":"dw=="}"#)
        #expect(try ClientEvent.e2eeReady(channelId: "c", epoch: 4).json() == #"{"channelId":"c","epoch":4,"type":"e2ee_ready"}"#)
        #expect(try ClientEvent.e2eeReset(channelId: "c", keyPackage: "a2s=").json() == #"{"channelId":"c","keyPackage":"a2s=","type":"e2ee_reset"}"#)
    }

    /// A DM as the server sends and lists it, read with what the phone needs: whether an old app
    /// sent it (absent means not), a page's cursor, and when the conversation began.
    @Test func theDMAnswersCarryWhatThePhoneNeeds() throws {
        guard case .dm(.message(let message)) = ServerEvent.decode(String(decoding: try Self.data("gateway-dm_message"), as: UTF8.self)) else {
            Issue.record("not a DM"); return
        }
        #expect(message == DirectMessage(id: "00000000-0000-4000-8000-000000000020", dmChannelId: "00000000-0000-4000-8000-000000000019",
                                         senderId: "00000000-0000-4000-8000-000000000002", ciphertext: "c2VhbGVkIGZvciB0aW0=", mlsEpoch: 1,
                                         createdAt: "2026-12-07T12:00:15.000000+00:00"))
        #expect(!message.fromOldApp)
        let decoder = JSONDecoder()
        let conversations = try decoder.decode([DirectConversation].self, from: Self.data("rest-dms"))
        #expect(conversations.first?.id == message.dmChannelId && conversations.first?.createdAt == "2026-12-07T12:00:14.000000+00:00")
        let page = try decoder.decode(DirectMessagesPage.self, from: Self.data("rest-dm-messages"))
        #expect(page.items == [message] && page.cursor == message.createdAt && !page.hasMore)
        let push = try #require(PushPayload(json: Self.data("push-dm")))
        #expect(push.kind == .dm && push.channelId == message.dmChannelId && push.messageId != nil)
        // The server sends `fromOldApp` only when true.
        let old = #"{"type":"dm_message","message":{"id":"m","dmChannelId":"d","senderId":"s","ciphertext":"c","mlsEpoch":1,"createdAt":"t","fromOldApp":true}}"#
        guard case .dm(.message(let fromOld)) = ServerEvent.decode(old) else { Issue.record("not a DM"); return }
        #expect(fromOld.fromOldApp)
    }

    /// The key events as crates/server/src/ws/events.rs makes them (no fixtures record them yet).
    @Test func theDMKeyEventsRead() {
        #expect(ServerEvent.decode(#"{"type":"dm_key_changed","userId":"u2"}"#) == .dm(.keyChanged(userId: "u2")))
        #expect(ServerEvent.decode(#"{"type":"dm_key_backup_changed","version":7}"#) == .dm(.keyBackupChanged(version: 7)))
        #expect(ServerEvent.decode(#"{"type":"dm_key_share","dmChannelId":"dm1"}"#) == .dm(.keyShare(dmChannelId: "dm1")))
        // One missing what it needs is unreadable, not a key event with a blank in it.
        #expect(ServerEvent.decode(#"{"type":"dm_key_changed"}"#) == .other(type: "dm_key_changed"))
        #expect(ServerEvent.decode(#"{"type":"dm_key_backup_changed","version":"7"}"#) == .other(type: "dm_key_backup_changed"))
    }

    /// What the phone sends for DMs, as the desktop sends it (src/stores/dm/store.ts) and the server
    /// reads it: `mlsEpoch` always 1, the id left out when there is none.
    @Test func theDMMessagesAreTheServers() throws {
        #expect(try ClientEvent.joinDM(dmChannelId: "d").json() == #"{"dmChannelId":"d","type":"join_dm"}"#)
        #expect(try ClientEvent.leaveDM(dmChannelId: "d").json() == #"{"dmChannelId":"d","type":"leave_dm"}"#)
        #expect(try ClientEvent.sendDM(dmChannelId: "d", ciphertext: "djI6eA==", id: "m1").json()
            == #"{"ciphertext":"djI6eA==","dmChannelId":"d","id":"m1","mlsEpoch":1,"type":"send_dm"}"#)
        #expect(try ClientEvent.sendDM(dmChannelId: "d", ciphertext: "djI6eA==", id: nil).json()
            == #"{"ciphertext":"djI6eA==","dmChannelId":"d","mlsEpoch":1,"type":"send_dm"}"#)
    }

    /// A refused send's `error` names its nonce: still `.error` with the message, and the nonce
    /// for Gateway.onError.
    @Test func anErrorNamesTheSendItRefuses() throws {
        let text = String(decoding: try Self.data("gateway-error-nonce"), as: UTF8.self)
        #expect(ServerEvent.decode(text) == .error("Message too long"))
        #expect(ServerEvent.errorNonce(text) == "send-2")
        #expect(ServerEvent.errorNonce(String(decoding: try Self.data("gateway-error"), as: UTF8.self)) == nil)
        #expect(ServerEvent.errorNonce(#"{"type":"message","nonce":"n"}"#) == nil)
    }

    private struct Unread: Error {}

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
