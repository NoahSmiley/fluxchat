import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

/// You and server settings against a real server: every route they call, as the owner (the first
/// account a fresh server has), with what the gateway tells another member. One at a time with
/// the other live tests (an extension of their suite), since sign-ups share SQLite's write lock.
extension LiveServerTests {
    /// The server's owner's name: whoever signed up first (`name`, on a fresh server).
    func ownerName(signingUp name: String) async throws -> String {
        let someone = try await signIn(name)
        someone.gateway.stop()
        let community = try #require(someone.store.community)
        return try #require(try await someone.api.members(serverId: community.id).first { $0.role == "owner" }?.username)
    }

    /// A 2 by 2 PNG, as an emoji or a sticker.
    static let png = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGNQuvzuPwgzwBgAYnYLiY8Rx9oAAAAASUVORK5CYII=")!

    @Test func serverSettingsRoundTrip() async throws {
        let suffix = String(UUID().uuidString.prefix(6)).lowercased()
        // The owner is there before Tim, and Tim before the owner's list of members is loaded.
        let ownerName = try await ownerName(signingUp: "lee\(suffix)")
        let tim = try await signIn("tim\(suffix)")
        let owner = try await signIn(ownerName)
        defer {
            owner.gateway.stop()
            tim.gateway.stop()
        }
        #expect(await eventually(5) { owner.gateway.isConnected && tim.gateway.isConnected })
        let manage = Management(chat: owner.store, service: owner.api)
        let community = try #require(owner.store.community)
        #expect(owner.store.powers.isOwner)

        // The server's name and thread cleanup, which every member hears; then back as they were.
        let name = community.name
        try await manage.renameServer("Renamed \(suffix)")
        #expect(await eventually(5) { tim.store.community?.name == "Renamed \(suffix)" })
        try await manage.renameServer(name)
        try await manage.setThreadCleanup(false)
        #expect(await eventually(5) { tim.store.community?.threadCleanup == false })
        try await manage.setThreadCleanup(true)

        // A category with a channel in it, made, moved, renamed and deleted.
        let shelf = try await manage.createChannel("shelf-\(suffix)", type: .category, parentId: nil)
        let notes = try await manage.createChannel("notes-\(suffix)", type: .text, parentId: nil)
        #expect(await eventually(5) { tim.store.channel(notes.id) != nil })
        try await manage.move(notes.id, to: shelf.id)
        let moved = try await owner.api.channels(serverId: community.id)
        #expect(moved.first { $0.id == notes.id }?.parentId == shelf.id)
        let drag = ChannelReorder.move(owner.store.channels, from: owner.store.channelRows.firstIndex { $0.id == notes.id }!, to: 0)
        try await manage.reorder(drag)
        #expect(try await owner.api.channels(serverId: community.id).first { $0.id == notes.id }?.parentId == nil)
        try await manage.renameChannel(notes.id, to: "jottings-\(suffix)")
        #expect(await eventually(5) { tim.store.channel(notes.id)?.name == "jottings-\(suffix)" })
        try await manage.deleteChannel(shelf.id)
        try await manage.deleteChannel(notes.id)
        #expect(await eventually(5) { tim.store.channel(notes.id) == nil && tim.store.channel(shelf.id) == nil })

        // A member made an admin and back, given a nickname, which everyone hears.
        try await manage.setRole(tim.store.me.id, to: "admin")
        #expect(await eventually(5) { tim.store.myRole == "admin" })
        try await manage.setRole(tim.store.me.id, to: "member")
        try await manage.setNickname(tim.store.me.id, to: "Timothy")
        #expect(await eventually(5) { tim.store.members[tim.store.me.id]?.nickname == "Timothy" })
        // A member can't remove anyone, and the server says so in words.
        await #expect(throws: ManagementError.self) {
            try await Management(chat: tim.store, service: tim.api).remove(owner.store.me.id)
        }

        // An emoji and a sticker from uploads, renamed and deleted.
        let file = FileManager.default.temporaryDirectory.appending(path: "dot-\(suffix).png")
        try Self.png.write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let emojiFile = try await owner.api.upload(file: file, filename: "dot.png", contentType: "image/png")
        try await manage.addEmoji("dot_\(suffix)", attachmentId: emojiFile.id)
        let emoji = try #require(owner.store.customEmojis.first { $0.name == "dot_\(suffix)" })
        #expect(emoji.uploaderUsername == owner.store.me.username)
        try await manage.deleteEmoji(emoji.id)
        #expect(try await owner.api.customEmojis(serverId: community.id).allSatisfy { $0.id != emoji.id })
        let stickerFile = try await owner.api.upload(file: file, filename: "dot.png", contentType: "image/png")
        try await manage.addSticker("dot \(suffix)", attachmentId: stickerFile.id)
        let sticker = try #require(owner.store.stickers.values.first { $0.name == "dot \(suffix)" })
        try await manage.renameSticker(sticker.id, to: "spot \(suffix)")
        #expect(await eventually(5) { tim.store.stickers[sticker.id]?.name == "spot \(suffix)" })
        try await manage.deleteSticker(sticker.id)

        // The audit log reads what was done, in sentences.
        let log = try await owner.api.auditLog(serverId: community.id, actions: ["channel_update", "member_nickname"])
        let sentences = log.items.map { AuditText.sentence(AuditText.describe($0)) }
        let me = owner.store.me.username
        #expect(sentences.contains("\(me) renamed the channel notes-\(suffix) to jottings-\(suffix)"))
        #expect(sentences.contains("\(me) changed tim\(suffix)'s nickname to Timothy"))
        #expect(log.retentionDays > 0)

        // Your profile: a username, an avatar and a header, as the server keeps them.
        let tinyAvatar = "data:image/png;base64,\(Self.png.base64EncodedString())"
        let profile = try await Management(chat: tim.store, service: tim.api)
            .updateProfile(ProfileUpdate(username: "timmy\(suffix)", image: .set(tinyAvatar), banner: .set(tinyAvatar)))
        #expect(profile.username == "timmy\(suffix)")
        #expect(profile.image?.hasPrefix("http") == true)
        #expect(profile.bannerCss?.hasPrefix("http") == true)
        #expect(await eventually(5) { owner.store.members[tim.store.me.id]?.username == "timmy\(suffix)" })
        let cleared = try await tim.api.updateProfile(ProfileUpdate(image: .remove, banner: .remove))
        #expect(cleared.image == nil && cleared.bannerCss == nil)
        #expect(try await tim.api.dmDevices().isEmpty)
    }
}
