import Foundation

// The REST routes behind You and server settings (crates/server/src/routes: users, servers,
// emojis, stickers, keys, audit_log), as the desktop's src/lib/api calls them.

/// What changes in `PATCH /api/users/me`: each field left nil stays as it is.
public struct ProfileUpdate: Sendable, Equatable {
    /// A field that is set, or cleared (`null`).
    public enum Picture: Sendable, Equatable {
        /// An image as a data URL (`data:image/png;base64,...`); the server keeps it as a file.
        case set(String)
        case remove
    }

    public var username: String?
    public var image: Picture?
    public var banner: Picture?

    public init(username: String? = nil, image: Picture? = nil, banner: Picture? = nil) {
        self.username = username
        self.image = image
        self.banner = banner
    }
}

extension ProfileUpdate: Encodable {
    private enum Key: String, CodingKey { case username, image, bannerCss }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Key.self)
        try c.encodeIfPresent(username, forKey: .username)
        for (picture, key) in [(image, Key.image), (banner, Key.bannerCss)] {
            switch picture {
            case .set(let url)?: try c.encode(url, forKey: key)
            // An explicit null clears it; a missing field leaves it.
            case .remove?: try c.encodeNil(forKey: key)
            case nil: break
            }
        }
    }
}

/// Your profile as `PATCH /api/users/me` answers it, the pictures as URLs.
public struct Profile: Decodable, Sendable, Equatable {
    public let id: String
    public let username: String
    public let email: String?
    public let image: String?
    public let bannerCss: String?
    public let status: String?
}

/// A channel's place, as `PUT .../channels/reorder` takes them.
public struct ReorderItem: Codable, Sendable, Equatable, Hashable {
    public let id: String
    public let parentId: String?
    public let position: Int

    public init(id: String, parentId: String?, position: Int) {
        self.id = id
        self.parentId = parentId
        self.position = position
    }

    private enum Key: String, CodingKey { case id, parentId, position }

    /// The parent always goes, `null` for the top: an absent one would leave the channel where it was.
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Key.self)
        try c.encode(id, forKey: .id)
        try c.encode(parentId, forKey: .parentId)
        try c.encode(position, forKey: .position)
    }
}

/// One of your computers that can read your direct messages: when it first and last started. Its
/// name is sealed in your key backup, which only your computers open.
public struct DeviceSeen: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public let createdAt: String
    public let lastSeen: String
}

/// A page of the audit log, newest first (routes/audit_log.rs).
public struct AuditLogPage: Decodable, Sendable, Equatable {
    public let items: [AuditEntry]
    /// Pass back for the next, older page.
    public let cursor: Int?
    public let hasMore: Bool
    /// Everyone who appears in the log, for the who filter.
    public let actors: [AuditActor]
    public let retentionDays: Int
}

public struct AuditActor: Decodable, Sendable, Equatable, Identifiable, Hashable {
    public let id: String
    public let username: String
    public let image: String?

    public init(id: String, username: String, image: String? = nil) {
        self.id = id
        self.username = username
        self.image = image
    }
}

public struct AuditEntry: Decodable, Sendable, Equatable, Identifiable {
    public let id: Int
    public let action: String
    public let targetType: String
    public let targetId: String?
    /// The target's name when it was done.
    public let targetName: String?
    public let details: JSONValue
    public let createdAt: String
    public let actor: AuditActor

    public init(id: Int, action: String, targetType: String, targetId: String? = nil, targetName: String?,
                details: JSONValue = .object([:]), createdAt: String, actor: AuditActor) {
        self.id = id
        self.action = action
        self.targetType = targetType
        self.targetId = targetId
        self.targetName = targetName
        self.details = details
        self.createdAt = createdAt
        self.actor = actor
    }
}

extension APIClient {
    // MARK: You

    /// Username, avatar and header. Pictures go as data URLs and come back as URLs.
    public func updateProfile(_ update: ProfileUpdate) async throws -> Profile {
        try await request("PATCH", "/api/users/me", body: update)
    }

    /// Your computers that can read your direct messages, the most recent first.
    public func dmDevices() async throws -> [DeviceSeen] {
        try await request("GET", "/api/users/me/dm-devices")
    }

    // MARK: The server

    /// Renames the server (the owner, as the desktop offers it) or turns cleaning up old threads
    /// on or off (admins).
    public func updateServer(serverId: String, name: String? = nil, threadCleanup: Bool? = nil) async throws -> Server {
        struct Body: Encodable, Sendable {
            let name: String?
            let threadCleanup: Bool?
        }
        return try await request("PATCH", "/api/servers/\(serverId.pathSafe)", body: Body(name: name, threadCleanup: threadCleanup))
    }

    /// Leaves the server; the owner can't.
    public func leaveServer(serverId: String) async throws {
        let _: NoContent = try await request("DELETE", "/api/servers/\(serverId.pathSafe)/members/me")
    }

    // MARK: Channels

    /// A text channel or a category (admins), under `parentId` when given.
    public func createChannel(serverId: String, name: String, type: ChannelKind, parentId: String?) async throws -> Channel {
        struct Body: Encodable, Sendable {
            let name: String
            let type: String
            let parentId: String?
        }
        return try await request("POST", "/api/servers/\(serverId.pathSafe)/channels",
                                 body: Body(name: name, type: type.rawValue, parentId: parentId))
    }

    /// A room of your own: a voice channel any member may open, which closes once it has been
    /// empty a while. The server refuses (409) while the room rules say no.
    public func createRoom(serverId: String, name: String) async throws -> Channel {
        struct Body: Encodable, Sendable {
            let name: String
            let type = "voice"
            let isRoom = true
        }
        return try await request("POST", "/api/servers/\(serverId.pathSafe)/channels", body: Body(name: name))
    }

    /// Renames a channel, sets a room's bitrate, or locks or unlocks a room.
    public func updateChannel(serverId: String, channelId: String, name: String? = nil, bitrate: Int? = nil,
                              isLocked: Bool? = nil) async throws -> Channel {
        struct Body: Encodable, Sendable {
            let name: String?
            let bitrate: Int?
            let isLocked: Bool?
        }
        return try await request("PATCH", "/api/servers/\(serverId.pathSafe)/channels/\(channelId.pathSafe)",
                                 body: Body(name: name, bitrate: bitrate, isLocked: isLocked))
    }

    /// Deletes a channel with its messages; a category with the channels in it.
    public func deleteChannel(serverId: String, channelId: String) async throws {
        let _: NoContent = try await request("DELETE", "/api/servers/\(serverId.pathSafe)/channels/\(channelId.pathSafe)")
    }

    /// New places for the channels that moved (admins).
    public func reorderChannels(serverId: String, items: [ReorderItem]) async throws {
        struct Body: Encodable, Sendable { let items: [ReorderItem] }
        let _: NoContent = try await request("PUT", "/api/servers/\(serverId.pathSafe)/channels/reorder", body: Body(items: items))
    }

    // MARK: Members

    /// What the server calls someone: yours, or as an admin someone else's. Empty or nil clears
    /// it; the answer is the nickname as kept.
    public func setNickname(serverId: String, userId: String, nickname: String?) async throws -> String? {
        struct Body: Encodable, Sendable { let nickname: String? }
        struct Answer: Decodable { let nickname: String? }
        let answer: Answer = try await request("PUT", "/api/servers/\(serverId.pathSafe)/members/\(userId.pathSafe)/nickname",
                                               body: Body(nickname: nickname))
        return answer.nickname
    }

    /// Takes someone out of the server.
    public func removeMember(serverId: String, userId: String) async throws {
        let _: NoContent = try await request("DELETE", "/api/servers/\(serverId.pathSafe)/members/\(userId.pathSafe)")
    }

    /// Makes someone an admin, or a member again (the route predates several servers).
    public func updateMemberRole(userId: String, role: String) async throws {
        struct Body: Encodable, Sendable { let role: String }
        let _: NoContent = try await request("PATCH", "/api/members/\(userId.pathSafe)/role", body: Body(role: role))
    }

    /// Server mute and deafen, kept until lifted, in every call of the server.
    public func setVoiceModeration(serverId: String, userId: String, muted: Bool, deafened: Bool) async throws {
        struct Body: Encodable, Sendable {
            let muted: Bool
            let deafened: Bool
        }
        let _: NoContent = try await request("PUT", "/api/servers/\(serverId.pathSafe)/members/\(userId.pathSafe)/voice",
                                             body: Body(muted: muted, deafened: deafened))
    }

    // MARK: Emoji and stickers

    /// A custom emoji from one of your uploads (admins).
    public func createEmoji(serverId: String, name: String, attachmentId: String) async throws -> CustomEmoji {
        struct Body: Encodable, Sendable {
            let name: String
            let attachmentId: String
        }
        return try await request("POST", "/api/servers/\(serverId.pathSafe)/emojis", body: Body(name: name, attachmentId: attachmentId))
    }

    public func deleteEmoji(serverId: String, emojiId: String) async throws {
        let _: NoContent = try await request("DELETE", "/api/servers/\(serverId.pathSafe)/emojis/\(emojiId.pathSafe)")
    }

    /// A sticker from one of your uploads (admins): PNG, APNG, GIF or WebP.
    public func createSticker(serverId: String, name: String, attachmentId: String) async throws -> Sticker {
        struct Body: Encodable, Sendable {
            let name: String
            let attachmentId: String
        }
        return try await request("POST", "/api/servers/\(serverId.pathSafe)/stickers", body: Body(name: name, attachmentId: attachmentId))
    }

    public func renameSticker(serverId: String, stickerId: String, name: String) async throws -> Sticker {
        struct Body: Encodable, Sendable { let name: String }
        return try await request("PATCH", "/api/servers/\(serverId.pathSafe)/stickers/\(stickerId.pathSafe)", body: Body(name: name))
    }

    public func deleteSticker(serverId: String, stickerId: String) async throws {
        let _: NoContent = try await request("DELETE", "/api/servers/\(serverId.pathSafe)/stickers/\(stickerId.pathSafe)")
    }

    // MARK: The audit log

    /// Admins: who did what, newest first; `actions` narrows it to those, `actorId` to one person.
    public func auditLog(serverId: String, actions: [String] = [], actorId: String? = nil, cursor: Int? = nil) async throws -> AuditLogPage {
        var query: [URLQueryItem] = []
        if !actions.isEmpty { query.append(URLQueryItem(name: "action", value: actions.joined(separator: ","))) }
        if let actorId { query.append(URLQueryItem(name: "actor", value: actorId)) }
        if let cursor { query.append(URLQueryItem(name: "cursor", value: String(cursor))) }
        return try await request("GET", "/api/servers/\(serverId.pathSafe)/audit-log", query: query)
    }
}
