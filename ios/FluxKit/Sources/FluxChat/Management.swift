import Foundation
import FluxProtocol

/// What You and server settings ask the server for. `APIClient` in the app, a fake in tests.
public protocol ManagementService: Sendable {
    func updateProfile(_ update: ProfileUpdate) async throws -> Profile
    func updateServer(serverId: String, name: String?, threadCleanup: Bool?) async throws -> Server
    func leaveServer(serverId: String) async throws
    func createChannel(serverId: String, name: String, type: ChannelKind, parentId: String?) async throws -> Channel
    func createRoom(serverId: String, name: String) async throws -> Channel
    func updateChannel(serverId: String, channelId: String, name: String?, bitrate: Int?, isLocked: Bool?) async throws -> Channel
    func deleteChannel(serverId: String, channelId: String) async throws
    func reorderChannels(serverId: String, items: [ReorderItem]) async throws
    func setNickname(serverId: String, userId: String, nickname: String?) async throws -> String?
    func removeMember(serverId: String, userId: String) async throws
    func updateMemberRole(userId: String, role: String) async throws
    func setVoiceModeration(serverId: String, userId: String, muted: Bool, deafened: Bool) async throws
    func saveNotificationSettings(_ settings: NotificationSettings) async throws
    func createEmoji(serverId: String, name: String, attachmentId: String) async throws -> CustomEmoji
    func deleteEmoji(serverId: String, emojiId: String) async throws
    func createSticker(serverId: String, name: String, attachmentId: String) async throws -> Sticker
    func renameSticker(serverId: String, stickerId: String, name: String) async throws -> Sticker
    func deleteSticker(serverId: String, stickerId: String) async throws
}

extension APIClient: ManagementService {}

/// Something the server refused or couldn't be reached for, in words for the person: the
/// server's own when it gave any ("Username already taken"), else what didn't happen.
public struct ManagementError: Error, LocalizedError, Equatable, Sendable {
    public let message: String

    public init(_ message: String) { self.message = message }

    public var errorDescription: String? { message }

    /// `fallback` says what didn't happen, in the desktop's words ("Failed to update channel.").
    public static func from(_ error: Error, fallback: String) -> ManagementError {
        if let known = error as? ManagementError { return known }
        if let api = error as? APIError {
            // The server's words when it said any; its bare status or an unreadable answer aren't for people.
            if api.kind != .unreadable, !api.message.hasPrefix("The server answered") {
                return ManagementError(api.message.hasSuffix(".") ? api.message : api.message + ".")
            }
            return ManagementError(fallback)
        }
        if error is URLError { return ManagementError("\(fallback) Check your connection and try again.") }
        return ManagementError(fallback)
    }
}

/// Changes to your profile and the community, shown at once where it is safe to: each optimistic
/// change goes back as it was when the server refuses it, and the error says why in plain words.
/// What only the server can decide (a new username, a channel's id) shows once it answers.
@MainActor
public struct Management {
    public let chat: ChatStore
    let service: any ManagementService

    public init(chat: ChatStore, service: any ManagementService) {
        self.chat = chat
        self.service = service
    }

    private var serverId: String {
        get throws {
            guard let id = chat.community?.id else { throw ManagementError("You aren't in a community yet.") }
            return id
        }
    }

    /// Runs `change`, then `call`; on failure puts back what `change` changed.
    private func optimistic<T>(_ fallback: String, change: () -> Void, undo: () -> Void,
                               call: () async throws -> T) async throws -> T {
        change()
        do {
            return try await call()
        } catch {
            undo()
            throw ManagementError.from(error, fallback: fallback)
        }
    }

    private func plain<T>(_ fallback: String, _ call: () async throws -> T) async throws -> T {
        do {
            return try await call()
        } catch {
            throw ManagementError.from(error, fallback: fallback)
        }
    }

    // MARK: You

    /// Username, avatar and header, as the server keeps them (it decides the pictures' addresses
    /// and whether a name is free), into your own member entry once it answers.
    @discardableResult
    public func updateProfile(_ update: ProfileUpdate, fallback: String = "Couldn't save your profile.") async throws -> Profile {
        if let username = update.username, let problem = Naming.usernameProblem(username) { throw ManagementError(problem + ".") }
        let profile = try await plain(fallback) { try await service.updateProfile(update) }
        let id = chat.me.id
        if chat.members[id] != nil {
            chat.members[id]?.username = profile.username
            chat.members[id]?.image = profile.image
            chat.members[id]?.bannerCss = profile.bannerCss
        }
        return profile
    }

    /// Online, idle, do not disturb or invisible, over the gateway: on every device of yours.
    public func setStatus(_ status: String) throws {
        let before = chat.myStatus
        chat.setStatus(status)
        if chat.myStatus == before, before != status {
            throw ManagementError("Not connected. Try again in a moment.")
        }
    }

    // MARK: Notifications

    /// Saved for every device; put back as they were if that fails.
    public func saveNotifications(_ next: NotificationSettings) async throws {
        let before = chat.notificationSettings
        try await optimistic("Couldn't save your notification settings.", change: { chat.notificationSettings = next },
                             undo: { chat.notificationSettings = before }) {
            try await service.saveNotificationSettings(next)
        }
    }

    // MARK: Members

    /// Someone's nickname (yours, or as one who outranks them theirs); empty goes back to the username.
    public func setNickname(_ userId: String, to typed: String) async throws {
        let nickname: String?
        switch Naming.nickname(typed) {
        case .problem(let problem): throw ManagementError(problem + ".")
        case .ok(let checked): nickname = checked
        }
        let server = try serverId
        let before = chat.members[userId]?.nickname
        let kept = try await optimistic("Couldn't change the nickname.", change: { chat.members[userId]?.nickname = nickname },
                                        undo: { chat.members[userId]?.nickname = before }) {
            try await service.setNickname(serverId: server, userId: userId, nickname: nickname)
        }
        chat.members[userId]?.nickname = kept
    }

    /// Makes them an admin, or a member again.
    public func setRole(_ userId: String, to role: String) async throws {
        _ = try serverId
        let before = chat.members[userId]?.role
        try await optimistic("Couldn't change their role.",
                             change: { chat.members[userId]?.role = role }, undo: { if let before { chat.members[userId]?.role = before } }) {
            try await service.updateMemberRole(userId: userId, role: role)
        }
    }

    /// Takes them out of the server: off the list at once, back on it if the server refuses.
    public func remove(_ userId: String) async throws {
        let server = try serverId
        let before = chat.members[userId]
        try await optimistic("Couldn't remove them.", change: { chat.members[userId] = nil },
                             undo: { if let before { chat.members[userId] = before } }) {
            try await service.removeMember(serverId: server, userId: userId)
        }
    }

    /// Server mute and deafen; the call's list shows it when the server says so.
    public func moderateVoice(_ userId: String, muted: Bool, deafened: Bool) async throws {
        let server = try serverId
        try await plain("Couldn't change that.") {
            try await service.setVoiceModeration(serverId: server, userId: userId, muted: muted, deafened: deafened)
        }
    }

    // MARK: The server

    public func renameServer(_ typed: String) async throws {
        if let problem = Naming.serverProblem(typed) { throw ManagementError(problem + ".") }
        let name = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        let server = try serverId
        let before = chat.community?.name
        try await optimistic("Couldn't rename the server.", change: { chat.community?.name = name },
                             undo: { if let before { chat.community?.name = before } }) {
            _ = try await service.updateServer(serverId: server, name: name, threadCleanup: nil)
        }
    }

    public func setThreadCleanup(_ on: Bool) async throws {
        let server = try serverId
        let before = chat.community?.threadCleanup
        try await optimistic("Couldn't change cleaning up threads.", change: { chat.community?.threadCleanup = on },
                             undo: { chat.community?.threadCleanup = before }) {
            _ = try await service.updateServer(serverId: server, name: nil, threadCleanup: on)
        }
    }

    /// Leaves the community; the app finds it has none once the server says so.
    public func leaveServer() async throws {
        let server = try serverId
        try await plain("Failed to leave server.") { try await service.leaveServer(serverId: server) }
    }

    // MARK: Channels

    /// A text channel or a category, under `parentId`; in the list once the server has made it.
    @discardableResult
    public func createChannel(_ typed: String, type: ChannelKind, parentId: String?) async throws -> Channel {
        let name = typed.trimmingCharacters(in: .whitespaces)
        if let problem = Naming.channelProblem(name) { throw ManagementError(problem + ".") }
        if type == .category, !ChannelReorder.canCreateCategory(under: parentId, in: chat.channels) {
            throw ManagementError("Categories go at most three deep.")
        }
        let server = try serverId
        let channel = try await plain(type == .category ? "Failed to create category." : "Failed to create channel.") {
            try await service.createChannel(serverId: server, name: name, type: type, parentId: parentId)
        }
        // The gateway may have brought it already.
        chat.handle(.channelCreated(channel))
        return channel
    }

    public func renameChannel(_ channelId: String, to typed: String) async throws {
        let name = typed.trimmingCharacters(in: .whitespaces)
        guard let index = chat.channels.firstIndex(where: { $0.id == channelId }) else { return }
        // Rooms are named freely; channels and categories as the server's rule has it.
        if !chat.channels[index].isRoom, let problem = Naming.channelProblem(name) { throw ManagementError(problem + ".") }
        if chat.channels[index].isRoom, name.isEmpty || name.count > 64 { throw ManagementError("Room names are 1 to 64 characters.") }
        let before = chat.channels[index].name
        guard before != name else { return }
        let server = try serverId
        try await optimistic(chat.channels[index].type == .category ? "Failed to update category." : "Failed to update channel.",
                             change: { setChannel(channelId) { $0.name = name } },
                             undo: { setChannel(channelId) { $0.name = before } }) {
            _ = try await service.updateChannel(serverId: server, channelId: channelId, name: name, bitrate: nil, isLocked: nil)
        }
    }

    /// Opens a room named "Room n" (the first free n), as the desktop's createRoom does, if the
    /// room rules allow one; listed at once, without waiting for the server's word that it opened.
    /// Joining its call is the app's. `connectedRoom`: the room your call is in.
    public func openRoom(connectedRoom: String?) async throws -> Channel {
        if let block = chat.openRoomBlock(connectedRoom: connectedRoom) { throw ManagementError(block.sentence) }
        let server = try serverId
        let name = chat.nextRoomName(connectedRoom: connectedRoom)
        let room = try await plain("Couldn't create the room.") { try await service.createRoom(serverId: server, name: name) }
        chat.handle(.channelCreated(room))
        return room
    }

    /// A room locked (only those let in may join) or open again.
    public func setLocked(_ channelId: String, _ locked: Bool) async throws {
        let server = try serverId
        let before = chat.channel(channelId)?.isLocked ?? false
        try await optimistic(locked ? "Couldn't lock the room." : "Couldn't unlock the room.",
                             change: { setChannel(channelId) { $0.isLocked = locked } },
                             undo: { setChannel(channelId) { $0.isLocked = before } }) {
            _ = try await service.updateChannel(serverId: server, channelId: channelId, name: nil, bitrate: nil, isLocked: locked)
        }
    }

    /// A room's sound quality, in bits a second.
    public func setBitrate(_ channelId: String, _ bitrate: Int) async throws {
        let server = try serverId
        let before = chat.channel(channelId)?.bitrate
        try await optimistic("Couldn't change the bitrate.", change: { setChannel(channelId) { $0.bitrate = bitrate } },
                             undo: { setChannel(channelId) { $0.bitrate = before } }) {
            _ = try await service.updateChannel(serverId: server, channelId: channelId, name: nil, bitrate: bitrate, isLocked: nil)
        }
    }

    /// Deletes a channel (a category with everything in it) once the server has.
    public func deleteChannel(_ channelId: String) async throws {
        let server = try serverId
        let channel = chat.channel(channelId)
        let noun = channel?.type == .category ? "category" : channel.map { $0.isRoom || $0.type == .voice } == true ? "room" : "channel"
        try await plain("Failed to delete \(noun).") {
            try await service.deleteChannel(serverId: server, channelId: channelId)
        }
        for id in ChannelReorder.descendants(of: channelId, in: chat.channels).union([channelId]) {
            chat.handle(.channelDeleted(channelId: id, serverId: server))
        }
    }

    /// New places for channels (`ChannelReorder`), in the list at once.
    public func reorder(_ items: [ReorderItem]) async throws {
        guard !items.isEmpty else { return }
        let server = try serverId
        let before = chat.channels
        try await optimistic("Couldn't move it.", change: { chat.channels = ChannelReorder.apply(items, to: before) },
                             undo: { chat.channels = before }) {
            try await service.reorderChannels(serverId: server, items: items)
        }
    }

    /// Into another category (nil: the top).
    public func move(_ channelId: String, to parentId: String?) async throws {
        try await reorder(ChannelReorder.reparent(chat.channels, id: channelId, to: parentId))
    }

    private func setChannel(_ id: String, _ change: (inout Channel) -> Void) {
        guard let index = chat.channels.firstIndex(where: { $0.id == id }) else { return }
        change(&chat.channels[index])
    }

    // MARK: Emoji and stickers

    /// A custom emoji from an upload; in the picker at once.
    public func addEmoji(_ name: String, attachmentId: String) async throws {
        if let problem = Naming.emojiProblem(name) { throw ManagementError(problem + ".") }
        let server = try serverId
        let emoji = try await plain("Upload failed.") {
            try await service.createEmoji(serverId: server, name: name, attachmentId: attachmentId)
        }
        if !chat.customEmojis.contains(where: { $0.id == emoji.id }) { chat.customEmojis.append(emoji) }
    }

    public func deleteEmoji(_ emojiId: String) async throws {
        let server = try serverId
        let before = chat.customEmojis
        try await optimistic("Failed to delete emoji.", change: { chat.customEmojis.removeAll { $0.id == emojiId } },
                             undo: { chat.customEmojis = before }) {
            try await service.deleteEmoji(serverId: server, emojiId: emojiId)
        }
    }

    /// A sticker from an upload; every app loads the set again when the server says it changed.
    public func addSticker(_ typed: String, attachmentId: String) async throws {
        if let problem = Naming.stickerProblem(typed) { throw ManagementError(problem + ".") }
        let server = try serverId
        let sticker = try await plain("Upload failed.") {
            try await service.createSticker(serverId: server, name: Naming.stickerName(typed), attachmentId: attachmentId)
        }
        chat.stickers[sticker.id] = sticker
    }

    public func renameSticker(_ stickerId: String, to typed: String) async throws {
        if let problem = Naming.stickerProblem(typed) { throw ManagementError(problem + ".") }
        let name = Naming.stickerName(typed)
        guard let before = chat.stickers[stickerId], before.name != name else { return }
        let server = try serverId
        let renamed = try await optimistic("Couldn't rename it.", change: { chat.stickers[stickerId] = before.renamed(name) },
                                           undo: { chat.stickers[stickerId] = before }) {
            try await service.renameSticker(serverId: server, stickerId: stickerId, name: name)
        }
        chat.stickers[stickerId] = renamed
    }

    public func deleteSticker(_ stickerId: String) async throws {
        let server = try serverId
        let before = chat.stickers[stickerId]
        try await optimistic("Couldn't delete it.", change: { chat.stickers[stickerId] = nil },
                             undo: { chat.stickers[stickerId] = before }) {
            try await service.deleteSticker(serverId: server, stickerId: stickerId)
        }
    }
}

extension Sticker {
    func renamed(_ name: String) -> Sticker {
        var renamed = self
        renamed.name = name
        return renamed
    }
}
