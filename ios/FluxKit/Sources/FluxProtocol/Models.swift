import Foundation

// The server's JSON, as crates/server/src/models.rs and the routes write it: camelCase fields,
// absent fields where the server skips empty ones.

public struct User: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public var username: String
    public var email: String?
    /// An absolute URL (the server serves profile images on its public address).
    public var image: String?
    /// online, idle, dnd or invisible; only `get-session` sends it.
    public var status: String?

    public init(id: String, username: String, email: String? = nil, image: String? = nil, status: String? = nil) {
        self.id = id
        self.username = username
        self.email = email
        self.image = image
        self.status = status
    }
}

/// What sign-in answers: the user and a session token (30 days).
public struct SignedIn: Decodable, Sendable, Equatable {
    public let user: User
    public let token: String

    public init(user: User, token: String) {
        self.user = user
        self.token = token
    }
}

/// The community. A server has one, which everyone joins.
public struct Server: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public var name: String
    public let ownerId: String
    public var role: String?
}

public enum ChannelKind: String, Codable, Sendable, Equatable {
    case text, voice, category
    /// `game` channels from early 2026, or anything newer than this app.
    case other

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = ChannelKind(rawValue: raw) ?? .other
    }
}

public struct Channel: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let serverId: String
    public var name: String
    public let type: ChannelKind
    public var parentId: String?
    public var position: Int
    /// A voice channel any member made; it closes once it has been empty for a while.
    public var isRoom: Bool
    public var isLocked: Bool
    public var bitrate: Int?
    public var creatorId: String?

    public init(
        id: String, serverId: String, name: String, type: ChannelKind, parentId: String? = nil,
        position: Int = 0, isRoom: Bool = false, isLocked: Bool = false
    ) {
        self.id = id
        self.serverId = serverId
        self.name = name
        self.type = type
        self.parentId = parentId
        self.position = position
        self.isRoom = isRoom
        self.isLocked = isLocked
    }

    private enum CodingKeys: String, CodingKey {
        case id, serverId, name, type, parentId, position, isRoom, isLocked, bitrate, creatorId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        serverId = try c.decode(String.self, forKey: .serverId)
        name = try c.decode(String.self, forKey: .name)
        type = try c.decode(ChannelKind.self, forKey: .type)
        parentId = try c.decodeIfPresent(String.self, forKey: .parentId)
        position = try c.decodeIfPresent(Int.self, forKey: .position) ?? 0
        // SQLite keeps these as 0 or 1, and the server sends them as numbers.
        isRoom = try c.decodeFlag(.isRoom)
        isLocked = try c.decodeFlag(.isLocked)
        bitrate = try c.decodeIfPresent(Int.self, forKey: .bitrate)
        creatorId = try c.decodeIfPresent(String.self, forKey: .creatorId)
    }
}

public struct Member: Codable, Sendable, Equatable, Identifiable {
    public let userId: String
    public let serverId: String
    /// owner, admin or member.
    public var role: String
    public var username: String
    public var image: String?
    public var joinedAt: String?

    public var id: String { userId }

    public init(userId: String, serverId: String, role: String, username: String, image: String? = nil, joinedAt: String? = nil) {
        self.userId = userId
        self.serverId = serverId
        self.role = role
        self.username = username
        self.image = image
        self.joinedAt = joinedAt
    }
}

public struct Attachment: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public var messageId: String?
    public let uploaderId: String
    public let filename: String
    public let contentType: String
    public let size: Int
    public let createdAt: String
    /// An image's size as shown (EXIF orientation applied), when the server could read it.
    public var width: Int?
    public var height: Int?

    public var isImage: Bool { contentType.hasPrefix("image/") }
}

public struct Message: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let channelId: String
    public let senderId: String
    public var content: String
    /// RFC 3339, as the server wrote it; `Timestamp.parse` reads it.
    public let createdAt: String
    public var editedAt: String?
    public var attachments: [Attachment]
    /// Link embeds once the server has unfurled them; shown from a later phase.
    public var embeds: [JSONValue]?
    public var suppressEmbeds: Bool

    public init(
        id: String, channelId: String, senderId: String, content: String, createdAt: String,
        editedAt: String? = nil, attachments: [Attachment] = [], embeds: [JSONValue]? = nil, suppressEmbeds: Bool = false
    ) {
        self.id = id
        self.channelId = channelId
        self.senderId = senderId
        self.content = content
        self.createdAt = createdAt
        self.editedAt = editedAt
        self.attachments = attachments
        self.embeds = embeds
        self.suppressEmbeds = suppressEmbeds
    }

    private enum CodingKeys: String, CodingKey {
        case id, channelId, senderId, content, createdAt, editedAt, attachments, embeds, suppressEmbeds
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        channelId = try c.decode(String.self, forKey: .channelId)
        senderId = try c.decode(String.self, forKey: .senderId)
        content = try c.decode(String.self, forKey: .content)
        createdAt = try c.decode(String.self, forKey: .createdAt)
        editedAt = try c.decodeIfPresent(String.self, forKey: .editedAt)
        // Left out when empty.
        attachments = try c.decodeIfPresent([Attachment].self, forKey: .attachments) ?? []
        embeds = try c.decodeIfPresent([JSONValue].self, forKey: .embeds)
        suppressEmbeds = try c.decodeIfPresent(Bool.self, forKey: .suppressEmbeds) ?? false
    }
}

public struct Reaction: Codable, Sendable, Equatable {
    public let messageId: String
    public let userId: String
    public let emoji: String

    public init(messageId: String, userId: String, emoji: String) {
        self.messageId = messageId
        self.userId = userId
        self.emoji = emoji
    }
}

/// A page of a channel's history, oldest first, with the reactions to its messages.
/// `cursor` asks for the page before it.
public struct MessagesPage: Decodable, Sendable, Equatable {
    public let items: [Message]
    public let cursor: String?
    public let hasMore: Bool
    public let reactions: [Reaction]

    public init(items: [Message], cursor: String?, hasMore: Bool, reactions: [Reaction] = []) {
        self.items = items
        self.cursor = cursor
        self.hasMore = hasMore
        self.reactions = reactions
    }

    private enum CodingKeys: String, CodingKey { case items, cursor, hasMore, reactions }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        items = try c.decode([Message].self, forKey: .items)
        cursor = try c.decodeIfPresent(String.self, forKey: .cursor)
        hasMore = try c.decode(Bool.self, forKey: .hasMore)
        reactions = try c.decodeIfPresent([Reaction].self, forKey: .reactions) ?? []
    }
}

public struct CustomEmoji: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let serverId: String
    public let name: String
    public let attachmentId: String
    public let filename: String
}

/// The emoji someone favorited, most recent first.
public struct EmojiFavorites: Decodable, Sendable, Equatable {
    public let standard: [String]
    public let customIds: [String]
}

public struct SSOLogin: Decodable, Sendable, Equatable {
    public let code: String
    public let expiresAt: String?
    public let loginUrl: String
}

public enum SSOPoll: Sendable, Equatable {
    /// Still waiting for the person; Athion's status word (`pending`).
    case waiting(String)
    case expired
    case complete(SignedIn)
}

public struct VoiceParticipant: Decodable, Sendable, Equatable {
    public let userId: String
    public let username: String
}

extension KeyedDecodingContainer {
    /// A flag the server may send as a boolean or as SQLite's 0 and 1.
    func decodeFlag(_ key: Key) throws -> Bool {
        if let flag = try? decodeIfPresent(Bool.self, forKey: key) { return flag }
        return (try decodeIfPresent(Int.self, forKey: key) ?? 0) != 0
    }
}
