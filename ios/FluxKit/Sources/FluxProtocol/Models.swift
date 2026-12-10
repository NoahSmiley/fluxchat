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
    /// The header across the top of their card: an absolute URL (or, from before the server kept
    /// headers as files, an image data URL).
    public var bannerCss: String?
    /// Their own join and leave sounds ("/files/<id>/<name>" under /api); only `get-session` sends them.
    public var introSoundUrl: String?
    public var exitSoundUrl: String?

    public init(id: String, username: String, email: String? = nil, image: String? = nil, status: String? = nil,
                bannerCss: String? = nil) {
        self.id = id
        self.username = username
        self.email = email
        self.image = image
        self.status = status
        self.bannerCss = bannerCss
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
public struct Server: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public var name: String
    public let ownerId: String
    public var role: String?
    public var createdAt: String?
    /// Quiet threads are archived, and empty ones deleted, on their own; admins turn it off.
    public var threadCleanup: Bool?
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
    /// What this server calls them instead of their username; nil when they have none.
    public var nickname: String?
    /// Their header, as `User.bannerCss`.
    public var bannerCss: String?

    public var id: String { userId }

    /// The name this server shows: their nickname here, else their username.
    public var displayName: String { nickname ?? username }

    public init(userId: String, serverId: String, role: String, username: String, image: String? = nil,
                joinedAt: String? = nil, nickname: String? = nil, bannerCss: String? = nil) {
        self.userId = userId
        self.serverId = serverId
        self.role = role
        self.username = username
        self.image = image
        self.joinedAt = joinedAt
        self.nickname = nickname
        self.bannerCss = bannerCss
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

    public init(id: String, messageId: String? = nil, uploaderId: String, filename: String, contentType: String, size: Int,
                createdAt: String, width: Int? = nil, height: Int? = nil) {
        self.id = id
        self.messageId = messageId
        self.uploaderId = uploaderId
        self.filename = filename
        self.contentType = contentType
        self.size = size
        self.createdAt = createdAt
        self.width = width
        self.height = height
    }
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
    /// Link embeds once the server has unfurled them (absent until then).
    public var embeds: [Embed]?
    public var suppressEmbeds: Bool
    /// When it was pinned to its channel, and by whom (absent while it isn't pinned).
    public var pinnedAt: String?
    public var pinnedBy: String?
    /// The message this one passes on, as it was.
    public var forward: Forward?
    public var poll: Poll?
    /// The thread it started, as history pages carry it (kept current by `thread_update`).
    public var thread: ChatThread?

    public init(
        id: String, channelId: String, senderId: String, content: String, createdAt: String,
        editedAt: String? = nil, attachments: [Attachment] = [], embeds: [Embed]? = nil, suppressEmbeds: Bool = false,
        pinnedAt: String? = nil, pinnedBy: String? = nil, forward: Forward? = nil, poll: Poll? = nil, thread: ChatThread? = nil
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
        self.pinnedAt = pinnedAt
        self.pinnedBy = pinnedBy
        self.forward = forward
        self.poll = poll
        self.thread = thread
    }

    private enum CodingKeys: String, CodingKey {
        case id, channelId, senderId, content, createdAt, editedAt, attachments, embeds, suppressEmbeds, pinnedAt, pinnedBy, forward, poll, thread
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
        embeds = try c.decodeIfPresent(Lossy<Embed>.self, forKey: .embeds)?.elements
        suppressEmbeds = try c.decodeIfPresent(Bool.self, forKey: .suppressEmbeds) ?? false
        // Newer parts, read leniently: a shape this app doesn't know mustn't lose the message.
        pinnedAt = try? c.decodeIfPresent(String.self, forKey: .pinnedAt)
        pinnedBy = try? c.decodeIfPresent(String.self, forKey: .pinnedBy)
        forward = try? c.decodeIfPresent(Forward.self, forKey: .forward)
        poll = try? c.decodeIfPresent(Poll.self, forKey: .poll)
        thread = try? c.decodeIfPresent(ChatThread.self, forKey: .thread)
    }
}

/// A thread (crates/server/src/threads.rs): a conversation started from a text channel's message,
/// kept as a channel of its own, so its messages are that channel's (`id`).
public struct ChatThread: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let serverId: String
    public let parentChannelId: String
    public var name: String
    /// The message it started from; nil once that message is deleted.
    public var starterMessageId: String?
    public let creatorId: String
    public let createdAt: String
    public var lastMessageAt: String
    /// Its messages, not counting the one it started from.
    public var messageCount: Int
    /// Quiet past its time: out of the lists of active threads until its next message.
    public var archived: Bool
    /// The last three people who wrote in it, the most recent first.
    public var recentSenderIds: [String]
    /// Whether the person asking follows it: only in answers to them (a list, a thread asked
    /// for), never in what the gateway broadcasts.
    public var following: Bool?

    public init(id: String, serverId: String, parentChannelId: String, name: String, starterMessageId: String?,
                creatorId: String, createdAt: String, lastMessageAt: String, messageCount: Int = 0,
                archived: Bool = false, recentSenderIds: [String] = [], following: Bool? = nil) {
        self.id = id
        self.serverId = serverId
        self.parentChannelId = parentChannelId
        self.name = name
        self.starterMessageId = starterMessageId
        self.creatorId = creatorId
        self.createdAt = createdAt
        self.lastMessageAt = lastMessageAt
        self.messageCount = messageCount
        self.archived = archived
        self.recentSenderIds = recentSenderIds
        self.following = following
    }

    private enum CodingKeys: String, CodingKey {
        case id, serverId, parentChannelId, name, starterMessageId, creatorId, createdAt, lastMessageAt, messageCount
        case archived, recentSenderIds, following
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        serverId = try c.decode(String.self, forKey: .serverId)
        parentChannelId = try c.decode(String.self, forKey: .parentChannelId)
        name = try c.decode(String.self, forKey: .name)
        starterMessageId = try c.decodeIfPresent(String.self, forKey: .starterMessageId)
        creatorId = try c.decodeIfPresent(String.self, forKey: .creatorId) ?? ""
        createdAt = try c.decode(String.self, forKey: .createdAt)
        lastMessageAt = try c.decodeIfPresent(String.self, forKey: .lastMessageAt) ?? createdAt
        messageCount = try c.decodeIfPresent(Int.self, forKey: .messageCount) ?? 0
        archived = try c.decodeFlag(.archived)
        // Older servers send none.
        recentSenderIds = (try? c.decodeIfPresent([String].self, forKey: .recentSenderIds)) ?? []
        following = c.contains(.following) ? try? c.decodeFlag(.following) : nil
    }
}

/// What a forwarded message carries of the original (crates/server/src/models.rs Forward).
public struct Forward: Codable, Sendable, Equatable {
    public struct File: Codable, Sendable, Equatable, Identifiable {
        public let id: String
        public let filename: String
        public let contentType: String
        public let size: Int
        public let width: Int?
        public let height: Int?

        /// As an attachment, to be shown like one.
        public var attachment: Attachment {
            Attachment(id: id, uploaderId: "", filename: filename, contentType: contentType, size: size, createdAt: "",
                       width: width, height: height)
        }
    }

    /// What the forwarder says of the original, when the reader can't see where it was: who
    /// wrote it, and where ("#general"; none for a direct message).
    public struct Told: Codable, Sendable, Equatable {
        public let authorName: String
        public let place: String?
    }

    public let messageId: String
    public let channelId: String
    public let authorId: String
    public let content: String
    public let createdAt: String
    public let editedAt: String?
    public let attachments: [File]
    public let told: Told?

    private enum CodingKeys: String, CodingKey {
        case messageId, channelId, authorId, content, createdAt, editedAt, attachments, told
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        messageId = try c.decode(String.self, forKey: .messageId)
        channelId = try c.decode(String.self, forKey: .channelId)
        authorId = try c.decode(String.self, forKey: .authorId)
        content = try c.decodeIfPresent(String.self, forKey: .content) ?? ""
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        editedAt = try c.decodeIfPresent(String.self, forKey: .editedAt)
        attachments = try c.decodeIfPresent([File].self, forKey: .attachments) ?? []
        told = try? c.decodeIfPresent(Told.self, forKey: .told)
    }
}

/// A poll as this person may see it (crates/server/src/polls.rs PollView): the results only
/// once they have voted, or once it has ended.
public struct Poll: Codable, Sendable, Equatable {
    public struct Tally: Codable, Sendable, Equatable {
        public let count: Int
        public let voterIds: [String]
    }

    public let question: String
    public let answers: [String]
    public let multi: Bool
    public let endsAt: String
    public var ended: Bool
    public var voterCount: Int
    public var results: [Tally]?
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
    /// Who added it, as the settings' list says; the picker groups the community's emoji by their id.
    public var uploaderId: String?
    public var uploaderUsername: String?
    public var uploaderImage: String?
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
    /// A moderator muted them; the server leaves it out when not.
    public var serverMuted: Bool
    /// A moderator deafened them; the server leaves it out when not.
    public var serverDeafened: Bool

    public init(userId: String, username: String, serverMuted: Bool = false, serverDeafened: Bool = false) {
        self.userId = userId
        self.username = username
        self.serverMuted = serverMuted
        self.serverDeafened = serverDeafened
    }

    private enum CodingKeys: String, CodingKey {
        case userId, username, serverMuted, serverDeafened
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        userId = try c.decode(String.self, forKey: .userId)
        username = try c.decode(String.self, forKey: .username)
        serverMuted = try c.decodeIfPresent(Bool.self, forKey: .serverMuted) ?? false
        serverDeafened = try c.decodeIfPresent(Bool.self, forKey: .serverDeafened) ?? false
    }
}

extension KeyedDecodingContainer {
    /// A flag the server may send as a boolean or as SQLite's 0 and 1.
    func decodeFlag(_ key: Key) throws -> Bool {
        if let flag = try? decodeIfPresent(Bool.self, forKey: key) { return flag }
        return (try decodeIfPresent(Int.self, forKey: key) ?? 0) != 0
    }
}
