import Foundation

/// What the gateway sends (crates/server/src/ws/events.rs): JSON objects tagged by a snake_case
/// `type`, the fields beside it. Types this app doesn't use yet arrive as `.other`.
public enum ServerEvent: Decodable, Sendable, Equatable {
    case message(Message)
    case messageEdit(messageId: String, content: String, editedAt: String)
    case messageDelete(messageId: String, channelId: String)
    case messageEmbeds(messageId: String, channelId: String, embeds: [Embed], suppressEmbeds: Bool)
    case typing(channelId: String, userId: String, active: Bool)
    case reactionAdd(Reaction)
    case reactionRemove(Reaction)
    /// online, idle, dnd or offline (invisible people show as offline to others).
    case presence(userId: String, status: String)
    /// Only what changed. `image` is nil when the picture stayed, `.some(nil)` when it was removed.
    case profileUpdate(userId: String, username: String?, image: String??)
    case voiceState(channelId: String, participants: [VoiceParticipant])
    /// `threadCleanup` from servers that send it.
    case serverUpdated(serverId: String, name: String, threadCleanup: Bool?)
    case memberJoined(Member)
    case memberLeft(serverId: String, userId: String)
    case memberRoleUpdated(serverId: String, userId: String, role: String)
    /// What the server calls someone now; nil when they went back to their username.
    case memberNicknameUpdated(serverId: String, userId: String, nickname: String?)
    /// `name` only when the channel was renamed.
    case channelUpdate(channelId: String, name: String?)
    /// Sent for every new channel, not only rooms (`room_created`).
    case channelCreated(Channel)
    /// Sent for every deleted channel, not only rooms (`room_deleted`).
    case channelDeleted(channelId: String, serverId: String)
    case error(String)
    /// Pinned (when, and by whom), or unpinned (both nil).
    case messagePin(messageId: String, channelId: String, pinnedAt: String?, pinnedBy: String? = nil)
    /// How many have voted. `voted` false comes to this person's own connections after they took
    /// their vote back: its results go with it, until the end.
    case pollUpdate(messageId: String, channelId: String, voterCount: Int, voted: Bool? = nil)
    /// The votes, to those who have voted after every vote, and to everyone once it ends.
    case pollResults(messageId: String, channelId: String, voterCount: Int, results: [Poll.Tally], ended: Bool)
    case stickersChanged(serverId: String)
    /// This person's read point moved: by them here, or on another device.
    case readState(channelId: String, lastReadAt: String?, lastReadMessageId: String?)
    case notificationSettings(NotificationSettings)
    /// A thread started, or changed (its name, its count and recent senders, archived or back).
    case threadCreated(ChatThread)
    case threadUpdate(ChatThread)
    case threadDeleted(threadId: String, parentChannelId: String, starterMessageId: String?)
    /// Calls: their encryption's relay, joins and leaves, and the room rules (Voice.swift).
    case voice(VoiceEvent)
    /// A room's music and soundboard (RoomMusic.swift).
    case room(RoomEvent)
    /// Direct messages, and their keys changing (DMEvent.swift).
    case dm(DMEvent)
    case other(type: String)

    private enum Key: String, CodingKey {
        case type, message, attachments, messageId, channelId, serverId, userId, content, editedAt
        case embeds, suppressEmbeds, active, emoji, status, username, image, participants, name
        case role, channel, pinnedAt, voterCount, results, ended, lastReadAt, lastReadMessageId, settings
        case thread, threadId, parentChannelId, starterMessageId, pinnedBy, voted
        case threadCleanup, nickname
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        let type = try c.decode(String.self, forKey: .type)
        switch type {
        case "message":
            var message = try c.decode(Message.self, forKey: .message)
            // The attachments travel beside the message, left out when there are none.
            if let attachments = try c.decodeIfPresent([Attachment].self, forKey: .attachments) {
                message.attachments = attachments
            }
            self = .message(message)
        case "message_edit":
            self = .messageEdit(
                messageId: try c.decode(String.self, forKey: .messageId),
                content: try c.decode(String.self, forKey: .content),
                editedAt: try c.decode(String.self, forKey: .editedAt)
            )
        case "message_delete":
            self = .messageDelete(
                messageId: try c.decode(String.self, forKey: .messageId),
                channelId: try c.decode(String.self, forKey: .channelId)
            )
        case "message_embeds":
            self = .messageEmbeds(
                messageId: try c.decode(String.self, forKey: .messageId),
                channelId: try c.decode(String.self, forKey: .channelId),
                embeds: try c.decode(Lossy<Embed>.self, forKey: .embeds).elements,
                suppressEmbeds: try c.decodeIfPresent(Bool.self, forKey: .suppressEmbeds) ?? false
            )
        case "typing":
            self = .typing(
                channelId: try c.decode(String.self, forKey: .channelId),
                userId: try c.decode(String.self, forKey: .userId),
                active: try c.decode(Bool.self, forKey: .active)
            )
        case "reaction_add", "reaction_remove":
            let reaction = Reaction(
                messageId: try c.decode(String.self, forKey: .messageId),
                userId: try c.decode(String.self, forKey: .userId),
                emoji: try c.decode(String.self, forKey: .emoji)
            )
            self = type == "reaction_add" ? .reactionAdd(reaction) : .reactionRemove(reaction)
        case "presence":
            self = .presence(
                userId: try c.decode(String.self, forKey: .userId),
                status: try c.decode(String.self, forKey: .status)
            )
        case "profile_update":
            let image: String?? = c.contains(.image) ? .some(try c.decodeIfPresent(String.self, forKey: .image)) : nil
            self = .profileUpdate(
                userId: try c.decode(String.self, forKey: .userId),
                username: try c.decodeIfPresent(String.self, forKey: .username),
                image: image
            )
        case "voice_state":
            self = .voiceState(
                channelId: try c.decode(String.self, forKey: .channelId),
                participants: try c.decode([VoiceParticipant].self, forKey: .participants)
            )
        case "server_updated":
            self = .serverUpdated(
                serverId: try c.decode(String.self, forKey: .serverId),
                name: try c.decode(String.self, forKey: .name),
                threadCleanup: try? c.decodeIfPresent(Bool.self, forKey: .threadCleanup)
            )
        case "member_joined":
            self = .memberJoined(Member(
                userId: try c.decode(String.self, forKey: .userId),
                serverId: try c.decode(String.self, forKey: .serverId),
                role: try c.decode(String.self, forKey: .role),
                username: try c.decode(String.self, forKey: .username),
                image: try c.decodeIfPresent(String.self, forKey: .image)
            ))
        case "member_left":
            self = .memberLeft(
                serverId: try c.decode(String.self, forKey: .serverId),
                userId: try c.decode(String.self, forKey: .userId)
            )
        case "member_role_updated":
            self = .memberRoleUpdated(
                serverId: try c.decode(String.self, forKey: .serverId),
                userId: try c.decode(String.self, forKey: .userId),
                role: try c.decode(String.self, forKey: .role)
            )
        case "member_nickname_updated":
            self = .memberNicknameUpdated(
                serverId: try c.decode(String.self, forKey: .serverId),
                userId: try c.decode(String.self, forKey: .userId),
                nickname: try c.decodeIfPresent(String.self, forKey: .nickname)
            )
        case "channel_update":
            self = .channelUpdate(
                channelId: try c.decode(String.self, forKey: .channelId),
                name: try c.decodeIfPresent(String.self, forKey: .name)
            )
        case "room_created":
            self = .channelCreated(try c.decode(Channel.self, forKey: .channel))
        case "room_deleted":
            self = .channelDeleted(
                channelId: try c.decode(String.self, forKey: .channelId),
                serverId: try c.decode(String.self, forKey: .serverId)
            )
        case "error":
            self = .error(try c.decode(String.self, forKey: .message))
        case "message_pin":
            self = .messagePin(
                messageId: try c.decode(String.self, forKey: .messageId),
                channelId: try c.decode(String.self, forKey: .channelId),
                pinnedAt: try c.decodeIfPresent(String.self, forKey: .pinnedAt),
                pinnedBy: try c.decodeIfPresent(String.self, forKey: .pinnedBy)
            )
        case "poll_update":
            self = .pollUpdate(
                messageId: try c.decode(String.self, forKey: .messageId),
                channelId: try c.decode(String.self, forKey: .channelId),
                voterCount: try c.decode(Int.self, forKey: .voterCount),
                voted: try c.decodeIfPresent(Bool.self, forKey: .voted)
            )
        case "poll_results":
            self = .pollResults(
                messageId: try c.decode(String.self, forKey: .messageId),
                channelId: try c.decode(String.self, forKey: .channelId),
                voterCount: try c.decode(Int.self, forKey: .voterCount),
                results: try c.decode([Poll.Tally].self, forKey: .results),
                ended: try c.decode(Bool.self, forKey: .ended)
            )
        case "read_state":
            self = .readState(
                channelId: try c.decode(String.self, forKey: .channelId),
                lastReadAt: try c.decodeIfPresent(String.self, forKey: .lastReadAt),
                lastReadMessageId: try c.decodeIfPresent(String.self, forKey: .lastReadMessageId)
            )
        case "notification_settings":
            self = .notificationSettings(try c.decode(NotificationSettings.self, forKey: .settings))
        case "stickers_changed":
            self = .stickersChanged(serverId: try c.decode(String.self, forKey: .serverId))
        case "thread_created":
            self = .threadCreated(try c.decode(ChatThread.self, forKey: .thread))
        case "thread_update":
            self = .threadUpdate(try c.decode(ChatThread.self, forKey: .thread))
        case "thread_deleted":
            self = .threadDeleted(
                threadId: try c.decode(String.self, forKey: .threadId),
                parentChannelId: try c.decode(String.self, forKey: .parentChannelId),
                starterMessageId: try c.decodeIfPresent(String.self, forKey: .starterMessageId)
            )
        default:
            if let voice = try VoiceEvent.decode(type, from: decoder) {
                self = .voice(voice)
            } else if let room = try RoomEvent.decode(type, from: decoder) {
                self = .room(room)
            } else if let dm = try DMEvent.decode(type, from: decoder) {
                self = .dm(dm)
            } else {
                self = .other(type: type)
            }
        }
    }

    /// The nonce an `error` frame carries: the id of the send it refuses (a DM's own id), when it
    /// answers one. `.error` keeps only the message; Gateway.onError hears both.
    static func errorNonce(_ text: String) -> String? {
        struct Frame: Decodable {
            let type: String
            let nonce: String?
        }
        guard let frame = try? JSONDecoder().decode(Frame.self, from: Data(text.utf8)), frame.type == "error" else { return nil }
        return frame.nonce
    }

    /// Decodes one gateway frame. A frame this app can't read becomes `.other` rather than an
    /// error, so a newer server never stops the event stream.
    public static func decode(_ text: String) -> ServerEvent {
        let data = Data(text.utf8)
        if let event = try? JSONDecoder().decode(ServerEvent.self, from: data) {
            return event
        }
        struct Tag: Decodable { let type: String? }
        return .other(type: (try? JSONDecoder().decode(Tag.self, from: data).type) ?? "unreadable")
    }
}
