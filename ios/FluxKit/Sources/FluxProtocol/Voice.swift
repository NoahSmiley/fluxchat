import Foundation

/// What the gateway says about calls (crates/server/src/ws/events.rs): the call encryption's
/// relay (docs/E2EE.md, "Messages"), who comes and goes, and the room rules. Binary values are
/// standard base64, opaque to the server.
public enum VoiceEvent: Sendable, Equatable {
    /// To the first person in: create the group (epoch 0) alone.
    case e2eeCreate(channelId: String)
    /// To every member at `epoch`: the changes to commit.
    case e2eeProposals(channelId: String, epoch: UInt64, add: [E2EEAdd], remove: [String])
    /// The winning commit, to the members of the old epoch who stay; `epoch` is the new one.
    case e2eeCommit(channelId: String, epoch: UInt64, commit: String)
    /// To each member the commit added; `epoch` is the new one.
    case e2eeWelcome(channelId: String, epoch: UInt64, welcome: String)
    /// To every member of `epoch`: start sending with its key.
    case e2eeExecute(channelId: String, epoch: UInt64)
    /// Someone joined or left a call (`action` is "join" or "leave"), with their own intro or exit
    /// sound's path under /api when they have one.
    case joinLeave(channelId: String, userId: String, username: String, action: String, soundUrl: String? = nil)
    /// A knock on a locked room was let in: join it.
    case knockAccepted(channelId: String)
    /// An admin moved this person into another call.
    case forceMove(targetChannelId: String, targetChannelName: String)
    case lockToggled(channelId: String, isLocked: Bool)

    /// The call it is about (for a force move, the one to go to).
    public var channelId: String {
        switch self {
        case let .e2eeCreate(id), let .e2eeProposals(id, _, _, _), let .e2eeCommit(id, _, _),
             let .e2eeWelcome(id, _, _), let .e2eeExecute(id, _), let .joinLeave(id, _, _, _, _),
             let .knockAccepted(id), let .forceMove(id, _), let .lockToggled(id, _):
            id
        }
    }

    public var isEncryption: Bool {
        switch self {
        case .e2eeCreate, .e2eeProposals, .e2eeCommit, .e2eeWelcome, .e2eeExecute: true
        default: false
        }
    }

    private enum Key: String, CodingKey {
        case channelId, epoch, add, remove, commit, welcome, userId, username, action
        case targetChannelId, targetChannelName, isLocked, soundUrl
    }

    /// The event for gateway `type`, or nil when it isn't one of these.
    static func decode(_ type: String, from decoder: Decoder) throws -> VoiceEvent? {
        let c = try decoder.container(keyedBy: Key.self)
        switch type {
        case "e2ee_create":
            return .e2eeCreate(channelId: try c.decode(String.self, forKey: .channelId))
        case "e2ee_proposals":
            return .e2eeProposals(
                channelId: try c.decode(String.self, forKey: .channelId),
                epoch: try c.decode(UInt64.self, forKey: .epoch),
                add: try c.decodeIfPresent([E2EEAdd].self, forKey: .add) ?? [],
                remove: try c.decodeIfPresent([String].self, forKey: .remove) ?? []
            )
        case "e2ee_commit":
            return .e2eeCommit(
                channelId: try c.decode(String.self, forKey: .channelId),
                epoch: try c.decode(UInt64.self, forKey: .epoch),
                commit: try c.decode(String.self, forKey: .commit)
            )
        case "e2ee_welcome":
            return .e2eeWelcome(
                channelId: try c.decode(String.self, forKey: .channelId),
                epoch: try c.decode(UInt64.self, forKey: .epoch),
                welcome: try c.decode(String.self, forKey: .welcome)
            )
        case "e2ee_execute":
            return .e2eeExecute(
                channelId: try c.decode(String.self, forKey: .channelId),
                epoch: try c.decode(UInt64.self, forKey: .epoch)
            )
        case "voice_join_leave":
            return .joinLeave(
                channelId: try c.decode(String.self, forKey: .channelId),
                userId: try c.decode(String.self, forKey: .userId),
                username: try c.decode(String.self, forKey: .username),
                action: try c.decode(String.self, forKey: .action),
                soundUrl: try? c.decodeIfPresent(String.self, forKey: .soundUrl)
            )
        case "room_knock_accepted":
            return .knockAccepted(channelId: try c.decode(String.self, forKey: .channelId))
        case "room_force_move":
            return .forceMove(
                targetChannelId: try c.decode(String.self, forKey: .targetChannelId),
                targetChannelName: try c.decode(String.self, forKey: .targetChannelName)
            )
        case "room_lock_toggled":
            return .lockToggled(
                channelId: try c.decode(String.self, forKey: .channelId),
                isLocked: try c.decode(Bool.self, forKey: .isLocked)
            )
        default:
            return nil
        }
    }
}

/// Someone to add to a call's MLS group, with their KeyPackage (base64).
public struct E2EEAdd: Codable, Sendable, Equatable {
    public let userId: String
    public let keyPackage: String

    public init(userId: String, keyPackage: String) {
        self.userId = userId
        self.keyPackage = keyPackage
    }

    private enum CodingKeys: String, CodingKey { case userId, keyPackage }

    /// An entry the phone can't read becomes an empty add, which the protocol core rejects, so
    /// one bad entry from the server doesn't drop the whole change.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        userId = (try? c.decode(String.self, forKey: .userId)) ?? ""
        keyPackage = (try? c.decode(String.self, forKey: .keyPackage)) ?? ""
    }
}

/// `POST /api/voice/token`: LiveKit access for a call: the voice room (`token`, `url`) and the
/// screen room, where screen shares are watched (`screenToken`, `screenUrl`; absent on a server
/// without one). With `viewer`, both are the screen room's, for a watcher that can't publish.
public struct VoiceToken: Decodable, Sendable, Equatable {
    public let token: String
    public let url: String
    public let screenToken: String?
    public let screenUrl: String?

    public init(token: String, url: String, screenToken: String? = nil, screenUrl: String? = nil) {
        self.token = token
        self.url = url
        self.screenToken = screenToken
        self.screenUrl = screenUrl
    }
}

extension APIClient {
    /// LiveKit access to the call in a voice channel or room. A locked room the person may not
    /// enter answers 403 ("This room is locked. Knock to get in.").
    public func voiceToken(channelId: String) async throws -> VoiceToken {
        // The phone reaches any voice server; the desktop app names the ones it was built with.
        struct Body: Encodable { let channelId: String; let voiceHosts: [String] }
        return try await request("POST", "/api/voice/token", body: Body(channelId: channelId, voiceHosts: ["*"]))
    }
}
