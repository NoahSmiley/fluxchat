import Foundation

// Gateway frames are JSON objects tagged by "type", with the payload fields beside it
// (crates/server/src/ws/events).

// MARK: - Client → server

enum VoiceAction: String, Encodable {
    case join
    case leave
}

enum WSClientEvent: Encodable {
    case sendMessage(channelId: String, content: String, attachmentIds: [String]?)
    case editMessage(messageId: String, content: String)
    case deleteMessage(messageId: String)
    case typingStart(channelId: String)
    case typingStop(channelId: String)
    case joinChannel(channelId: String)
    case leaveChannel(channelId: String)
    case addReaction(messageId: String, emoji: String)
    case removeReaction(messageId: String, emoji: String)
    case joinDM(dmChannelId: String)
    case leaveDM(dmChannelId: String)
    case sendDM(dmChannelId: String, ciphertext: String, mlsEpoch: Int)
    case voiceStateUpdate(channelId: String, action: VoiceAction)
    case shareServerKey(serverId: String, userId: String, encryptedKey: String)
    case requestServerKey(serverId: String)
    case ping

    private enum CodingKeys: String, CodingKey {
        case type, channelId, messageId, dmChannelId, serverId, userId
        case content, attachmentIds, emoji, ciphertext, mlsEpoch, action, encryptedKey
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(type, forKey: .type)

        switch self {
        case let .sendMessage(channelId, content, attachmentIds):
            try container.encode(channelId, forKey: .channelId)
            try container.encode(content, forKey: .content)
            try container.encodeIfPresent(attachmentIds, forKey: .attachmentIds)
        case let .editMessage(messageId, content):
            try container.encode(messageId, forKey: .messageId)
            try container.encode(content, forKey: .content)
        case let .deleteMessage(messageId):
            try container.encode(messageId, forKey: .messageId)
        case let .typingStart(channelId), let .typingStop(channelId),
             let .joinChannel(channelId), let .leaveChannel(channelId):
            try container.encode(channelId, forKey: .channelId)
        case let .addReaction(messageId, emoji), let .removeReaction(messageId, emoji):
            try container.encode(messageId, forKey: .messageId)
            try container.encode(emoji, forKey: .emoji)
        case let .joinDM(dmChannelId), let .leaveDM(dmChannelId):
            try container.encode(dmChannelId, forKey: .dmChannelId)
        case let .sendDM(dmChannelId, ciphertext, mlsEpoch):
            try container.encode(dmChannelId, forKey: .dmChannelId)
            try container.encode(ciphertext, forKey: .ciphertext)
            try container.encode(mlsEpoch, forKey: .mlsEpoch)
        case let .voiceStateUpdate(channelId, action):
            try container.encode(channelId, forKey: .channelId)
            try container.encode(action, forKey: .action)
        case let .shareServerKey(serverId, userId, encryptedKey):
            try container.encode(serverId, forKey: .serverId)
            try container.encode(userId, forKey: .userId)
            try container.encode(encryptedKey, forKey: .encryptedKey)
        case let .requestServerKey(serverId):
            try container.encode(serverId, forKey: .serverId)
        case .ping:
            break
        }
    }

    private var type: String {
        switch self {
        case .sendMessage: "send_message"
        case .editMessage: "edit_message"
        case .deleteMessage: "delete_message"
        case .typingStart: "typing_start"
        case .typingStop: "typing_stop"
        case .joinChannel: "join_channel"
        case .leaveChannel: "leave_channel"
        case .addReaction: "add_reaction"
        case .removeReaction: "remove_reaction"
        case .joinDM: "join_dm"
        case .leaveDM: "leave_dm"
        case .sendDM: "send_dm"
        case .voiceStateUpdate: "voice_state_update"
        case .shareServerKey: "share_server_key"
        case .requestServerKey: "request_server_key"
        case .ping: "ping"
        }
    }
}

// MARK: - Server → client

enum WSServerEvent: Decodable {
    case message(MessageEvent)
    case messageEdit(MessageEditEvent)
    case messageDelete(MessageDeleteEvent)
    case typing(TypingEvent)
    case presence(PresenceEvent)
    case voiceState(VoiceStateEvent)
    case reactionAdd(ReactionEvent)
    case reactionRemove(ReactionEvent)
    case dmMessage(DMMessageEvent)
    case memberJoined(MemberJoinedEvent)
    case memberLeft(MemberLeftEvent)
    case channelUpdate(ChannelUpdateEvent)
    case profileUpdate(ProfileUpdateEvent)
    case serverUpdated(ServerUpdatedEvent)
    case serverKeyShared(ServerKeySharedEvent)
    case serverKeyRequested(ServerKeyRequestedEvent)
    case error(message: String)
    /// A type this client has no use for (Spotify, rooms, soundboard, roles, activities...).
    case unhandled(type: String)

    private enum CodingKeys: String, CodingKey {
        case type, message
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decode(String.self, forKey: .type)
        let payload = try decoder.singleValueContainer()

        switch type {
        case "message": self = .message(try payload.decode(MessageEvent.self))
        case "message_edit": self = .messageEdit(try payload.decode(MessageEditEvent.self))
        case "message_delete": self = .messageDelete(try payload.decode(MessageDeleteEvent.self))
        case "typing": self = .typing(try payload.decode(TypingEvent.self))
        case "presence": self = .presence(try payload.decode(PresenceEvent.self))
        case "voice_state": self = .voiceState(try payload.decode(VoiceStateEvent.self))
        case "reaction_add": self = .reactionAdd(try payload.decode(ReactionEvent.self))
        case "reaction_remove": self = .reactionRemove(try payload.decode(ReactionEvent.self))
        case "dm_message": self = .dmMessage(try payload.decode(DMMessageEvent.self))
        case "member_joined": self = .memberJoined(try payload.decode(MemberJoinedEvent.self))
        case "member_left": self = .memberLeft(try payload.decode(MemberLeftEvent.self))
        case "channel_update": self = .channelUpdate(try payload.decode(ChannelUpdateEvent.self))
        case "profile_update": self = .profileUpdate(try payload.decode(ProfileUpdateEvent.self))
        case "server_updated": self = .serverUpdated(try payload.decode(ServerUpdatedEvent.self))
        case "server_key_shared": self = .serverKeyShared(try payload.decode(ServerKeySharedEvent.self))
        case "server_key_requested": self = .serverKeyRequested(try payload.decode(ServerKeyRequestedEvent.self))
        case "error": self = .error(message: try container.decode(String.self, forKey: .message))
        default: self = .unhandled(type: type)
        }
    }
}

struct MessageEvent: Decodable {
    let message: Message
    /// Sent beside the message rather than inside it; omitted when empty.
    let attachments: [Attachment]?
}

struct MessageEditEvent: Decodable {
    let messageId: String
    let content: String
    let editedAt: String
}

struct MessageDeleteEvent: Decodable {
    let messageId: String
    let channelId: String
}

struct TypingEvent: Decodable {
    let channelId: String
    let userId: String
    let active: Bool
}

struct PresenceEvent: Decodable {
    let userId: String
    /// "online", "idle", "dnd" or "offline".
    let status: String
}

struct VoiceStateEvent: Decodable {
    let channelId: String
    let participants: [VoiceParticipant]
}

struct ReactionEvent: Decodable {
    let messageId: String
    let userId: String
    let emoji: String
}

struct DMMessageEvent: Decodable {
    let message: DMMessage
}

struct MemberJoinedEvent: Decodable {
    let serverId: String
    let userId: String
    let username: String
    let image: String?
}

struct MemberLeftEvent: Decodable {
    let serverId: String
    let userId: String
}

struct ChannelUpdateEvent: Decodable {
    let channelId: String
    /// Present only when the channel was renamed.
    let name: String?
}

/// Only the fields that changed are sent; an explicit `"image": null` means the avatar was removed.
struct ProfileUpdateEvent: Decodable {
    let userId: String
    let username: String?
    /// `nil` when the avatar did not change, `.some(nil)` when it was removed.
    let image: String??

    private enum CodingKeys: String, CodingKey {
        case userId, username, image
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        userId = try container.decode(String.self, forKey: .userId)
        username = try container.decodeIfPresent(String.self, forKey: .username)
        image = container.contains(.image) ? .some(try container.decodeIfPresent(String.self, forKey: .image)) : nil
    }
}

struct ServerUpdatedEvent: Decodable {
    let serverId: String
    let name: String
}

struct ServerKeySharedEvent: Decodable {
    let serverId: String
    let encryptedKey: String
    let senderId: String
}

struct ServerKeyRequestedEvent: Decodable {
    let serverId: String
    let userId: String
}
