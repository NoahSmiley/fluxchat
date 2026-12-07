import Foundation

/// What the app sends over the gateway (crates/server/src/ws/events.rs, `ClientEvent`): a snake_case
/// `type` with camelCase fields beside it.
public enum ClientEvent: Encodable, Sendable, Equatable {
    /// `nonce`: the same one on a repeat, which the server then answers without storing it twice.
    case sendMessage(channelId: String, content: String, attachmentIds: [String] = [], nonce: String? = nil)
    /// Read to here: the server keeps it for every device.
    case ack(channelId: String, messageId: String)
    case editMessage(messageId: String, content: String)
    case deleteMessage(messageId: String)
    case addReaction(messageId: String, emoji: String)
    case removeReaction(messageId: String, emoji: String)
    /// Subscribes to a channel's messages, reactions and typing.
    case joinChannel(channelId: String)
    case leaveChannel(channelId: String)
    case typingStart(channelId: String)
    case typingStop(channelId: String)
    case updateStatus(status: String)
    /// The answers this person chooses (by index; one unless the poll takes several).
    case pollVote(messageId: String, answers: [Int])
    case ping

    private enum Key: String, CodingKey {
        case type, channelId, messageId, content, attachmentIds, emoji, status, answers, nonce
    }

    public var type: String {
        switch self {
        case .sendMessage: "send_message"
        case .editMessage: "edit_message"
        case .deleteMessage: "delete_message"
        case .addReaction: "add_reaction"
        case .removeReaction: "remove_reaction"
        case .joinChannel: "join_channel"
        case .leaveChannel: "leave_channel"
        case .typingStart: "typing_start"
        case .typingStop: "typing_stop"
        case .updateStatus: "update_status"
        case .ack: "ack"
        case .pollVote: "poll_vote"
        case .ping: "ping"
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Key.self)
        try c.encode(type, forKey: .type)
        switch self {
        case let .sendMessage(channelId, content, attachmentIds, nonce):
            try c.encode(channelId, forKey: .channelId)
            try c.encode(content, forKey: .content)
            if !attachmentIds.isEmpty { try c.encode(attachmentIds, forKey: .attachmentIds) }
            try c.encodeIfPresent(nonce, forKey: .nonce)
        case let .ack(channelId, messageId):
            try c.encode(channelId, forKey: .channelId)
            try c.encode(messageId, forKey: .messageId)
        case let .editMessage(messageId, content):
            try c.encode(messageId, forKey: .messageId)
            try c.encode(content, forKey: .content)
        case let .deleteMessage(messageId):
            try c.encode(messageId, forKey: .messageId)
        case let .addReaction(messageId, emoji), let .removeReaction(messageId, emoji):
            try c.encode(messageId, forKey: .messageId)
            try c.encode(emoji, forKey: .emoji)
        case let .joinChannel(channelId), let .leaveChannel(channelId),
             let .typingStart(channelId), let .typingStop(channelId):
            try c.encode(channelId, forKey: .channelId)
        case let .updateStatus(status):
            try c.encode(status, forKey: .status)
        case let .pollVote(messageId, answers):
            try c.encode(messageId, forKey: .messageId)
            try c.encode(answers, forKey: .answers)
        case .ping:
            break
        }
    }

    /// The frame as sent: compact JSON, slashes unescaped.
    public func json() throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes, .sortedKeys]
        return String(decoding: try encoder.encode(self), as: UTF8.self)
    }
}
