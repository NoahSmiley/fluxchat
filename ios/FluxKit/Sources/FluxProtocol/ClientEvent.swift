import Foundation

/// What the app sends over the gateway (crates/server/src/ws/events.rs, `ClientEvent`): a snake_case
/// `type` with camelCase fields beside it.
public enum ClientEvent: Encodable, Sendable, Equatable {
    /// `nonce`: the same one on a repeat, which the server then answers without storing it twice.
    case sendMessage(channelId: String, content: String, attachmentIds: [String] = [], nonce: String? = nil)
    /// A poll, sent as a message whose text is its question (`send_message` with `poll`).
    case postPoll(channelId: String, poll: NewPoll, nonce: String? = nil)
    /// Read to here: the server keeps it for every device.
    case ack(channelId: String, messageId: String)
    case editMessage(messageId: String, content: String)
    case deleteMessage(messageId: String)
    /// The author takes a message's link previews away, for everyone.
    case suppressEmbeds(messageId: String)
    case addReaction(messageId: String, emoji: String)
    case removeReaction(messageId: String, emoji: String)
    /// Subscribes to a channel's messages, reactions and typing.
    case joinChannel(channelId: String)
    case leaveChannel(channelId: String)
    case typingStart(channelId: String)
    case typingStop(channelId: String)
    case updateStatus(status: String)
    /// Admins pin and unpin a channel's messages.
    case pinMessage(messageId: String)
    case unpinMessage(messageId: String)
    /// A channel message into another text channel of the server: the server makes the forward.
    case forwardMessage(messageId: String, channelId: String)
    /// The answers this person chooses (by index; one unless the poll takes several).
    case pollVote(messageId: String, answers: [Int])
    /// Its author or an admin ends a poll before its time.
    case pollEnd(messageId: String)
    /// Into a call (`voice_state_update`, `action: join`), saying it speaks the call protocol
    /// (`e2ee: 1`, docs/E2EE.md). `resume` takes back this person's own seat, with its MLS leaf,
    /// after their connection dropped.
    case voiceJoin(channelId: String, resume: Bool = false)
    case voiceLeave(channelId: String)
    /// Asks to be let into a locked room.
    case roomKnock(channelId: String)
    /// The call encryption's messages to the relay (docs/E2EE.md, "Messages"), base64.
    case e2eeKeyPackage(channelId: String, keyPackage: String)
    /// `epoch` is the epoch the commit was made in.
    case e2eeCommit(channelId: String, epoch: UInt64, commit: String, welcome: String?)
    case e2eeReady(channelId: String, epoch: UInt64)
    case e2eeReset(channelId: String, keyPackage: String)
    /// Plays a soundboard sound for everyone in the room this person is in.
    case playSound(channelId: String, soundId: String)
    /// Subscribes to a DM's messages, as joinChannel does to a channel's.
    case joinDM(dmChannelId: String)
    case leaveDM(dmChannelId: String)
    /// A DM sealed on this phone (docs/E2EE.md, "Sending"). `id`: the one its encryption names,
    /// which the server stores it under and names in an `error` refusing it; apps from before chose none.
    case sendDM(dmChannelId: String, ciphertext: String, id: String?)
    case ping

    private enum Key: String, CodingKey {
        case type, channelId, messageId, content, attachmentIds, emoji, status, answers, nonce
        case action, e2ee, resume, keyPackage, epoch, commit, welcome, soundId, poll
        case dmChannelId, ciphertext, mlsEpoch, id
    }

    /// The call protocol this app speaks (crates/server/src/e2ee.rs, `PROTOCOL`).
    public static let callProtocol = 1
    /// Every DM's `mlsEpoch`, as the desktop sends it (a leftover name; nothing else uses it).
    static let dmEpoch = 1

    public var type: String {
        switch self {
        case .sendMessage, .postPoll: "send_message"
        case .editMessage: "edit_message"
        case .deleteMessage: "delete_message"
        case .suppressEmbeds: "suppress_embeds"
        case .addReaction: "add_reaction"
        case .removeReaction: "remove_reaction"
        case .joinChannel: "join_channel"
        case .leaveChannel: "leave_channel"
        case .typingStart: "typing_start"
        case .typingStop: "typing_stop"
        case .updateStatus: "update_status"
        case .ack: "ack"
        case .pinMessage: "pin_message"
        case .unpinMessage: "unpin_message"
        case .forwardMessage: "forward_message"
        case .pollVote: "poll_vote"
        case .pollEnd: "poll_end"
        case .voiceJoin, .voiceLeave: "voice_state_update"
        case .roomKnock: "room_knock"
        case .e2eeKeyPackage: "e2ee_key_package"
        case .e2eeCommit: "e2ee_commit"
        case .e2eeReady: "e2ee_ready"
        case .e2eeReset: "e2ee_reset"
        case .playSound: "play_sound"
        case .joinDM: "join_dm"
        case .leaveDM: "leave_dm"
        case .sendDM: "send_dm"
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
        case let .postPoll(channelId, poll, nonce):
            try c.encode(channelId, forKey: .channelId)
            try c.encode(poll.question, forKey: .content)
            try c.encode(poll, forKey: .poll)
            try c.encodeIfPresent(nonce, forKey: .nonce)
        case let .ack(channelId, messageId):
            try c.encode(channelId, forKey: .channelId)
            try c.encode(messageId, forKey: .messageId)
        case let .editMessage(messageId, content):
            try c.encode(messageId, forKey: .messageId)
            try c.encode(content, forKey: .content)
        case let .deleteMessage(messageId), let .suppressEmbeds(messageId), let .pinMessage(messageId),
             let .unpinMessage(messageId), let .pollEnd(messageId):
            try c.encode(messageId, forKey: .messageId)
        case let .addReaction(messageId, emoji), let .removeReaction(messageId, emoji):
            try c.encode(messageId, forKey: .messageId)
            try c.encode(emoji, forKey: .emoji)
        case let .joinChannel(channelId), let .leaveChannel(channelId),
             let .typingStart(channelId), let .typingStop(channelId):
            try c.encode(channelId, forKey: .channelId)
        case let .updateStatus(status):
            try c.encode(status, forKey: .status)
        case let .forwardMessage(messageId, channelId):
            try c.encode(messageId, forKey: .messageId)
            try c.encode(channelId, forKey: .channelId)
        case let .pollVote(messageId, answers):
            try c.encode(messageId, forKey: .messageId)
            try c.encode(answers, forKey: .answers)
        case let .voiceJoin(channelId, resume):
            try c.encode(channelId, forKey: .channelId)
            try c.encode("join", forKey: .action)
            try c.encode(Self.callProtocol, forKey: .e2ee)
            if resume { try c.encode(true, forKey: .resume) }
        case let .voiceLeave(channelId):
            try c.encode(channelId, forKey: .channelId)
            try c.encode("leave", forKey: .action)
        case let .roomKnock(channelId):
            try c.encode(channelId, forKey: .channelId)
        case let .e2eeKeyPackage(channelId, keyPackage), let .e2eeReset(channelId, keyPackage):
            try c.encode(channelId, forKey: .channelId)
            try c.encode(keyPackage, forKey: .keyPackage)
        case let .e2eeCommit(channelId, epoch, commit, welcome):
            try c.encode(channelId, forKey: .channelId)
            try c.encode(epoch, forKey: .epoch)
            try c.encode(commit, forKey: .commit)
            try c.encodeIfPresent(welcome, forKey: .welcome)
        case let .e2eeReady(channelId, epoch):
            try c.encode(channelId, forKey: .channelId)
            try c.encode(epoch, forKey: .epoch)
        case let .playSound(channelId, soundId):
            try c.encode(channelId, forKey: .channelId)
            try c.encode(soundId, forKey: .soundId)
        case let .joinDM(dmChannelId), let .leaveDM(dmChannelId):
            try c.encode(dmChannelId, forKey: .dmChannelId)
        case let .sendDM(dmChannelId, ciphertext, id):
            try c.encode(dmChannelId, forKey: .dmChannelId)
            try c.encode(ciphertext, forKey: .ciphertext)
            try c.encode(Self.dmEpoch, forKey: .mlsEpoch)
            try c.encodeIfPresent(id, forKey: .id)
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
