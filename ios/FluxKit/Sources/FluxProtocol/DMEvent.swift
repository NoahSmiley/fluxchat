import Foundation

/// What the gateway says about direct messages (crates/server/src/ws/events.rs; docs/E2EE.md,
/// "Server"): a message, and the key events that tell the phone to fetch keys again.
public enum DMEvent: Sendable, Equatable {
    /// A DM in a conversation this person is in, theirs included.
    case message(DirectMessage)
    /// Someone this person has a DM with changed their current key (a 0.6 upload or a key
    /// backup), or set up: their keys are fetched again before the next message to them.
    case keyChanged(userId: String)
    /// A new version of this person's own key backup, written by one of their computers.
    case keyBackupChanged(version: Int)
    /// The other person in the DM re-shared earlier conversation keys.
    case keyShare(dmChannelId: String)

    private enum Key: String, CodingKey {
        case message, userId, version, dmChannelId
    }

    /// The event a frame of this `type` is, or nil for one that isn't about DMs.
    static func decode(_ type: String, from decoder: Decoder) throws -> DMEvent? {
        let c = try decoder.container(keyedBy: Key.self)
        switch type {
        case "dm_message":
            return .message(try c.decode(DirectMessage.self, forKey: .message))
        case "dm_key_changed":
            return .keyChanged(userId: try c.decode(String.self, forKey: .userId))
        case "dm_key_backup_changed":
            return .keyBackupChanged(version: try c.decode(Int.self, forKey: .version))
        case "dm_key_share":
            return .keyShare(dmChannelId: try c.decode(String.self, forKey: .dmChannelId))
        default:
            return nil
        }
    }
}
