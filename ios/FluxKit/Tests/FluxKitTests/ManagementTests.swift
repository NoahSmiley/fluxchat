import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

/// The server, for You and server settings: answers as asked, or refuses every call while `refusing`.
final class FakeManagement: ManagementService, @unchecked Sendable {
    private let lock = NSLock()
    private var _calls: [String] = []
    var refusing: APIError?
    /// Holds calls until `release()`, to see what shows before the server answers.
    private var held: [CheckedContinuation<Void, Never>]?

    var calls: [String] { lock.withLock { _calls } }

    func hold() { lock.withLock { held = [] } }

    func release() {
        let waiting = lock.withLock { () -> [CheckedContinuation<Void, Never>] in
            defer { held = nil }
            return held ?? []
        }
        waiting.forEach { $0.resume() }
    }

    private func call(_ name: String) async throws {
        let wait = lock.withLock { () -> Bool in
            _calls.append(name)
            return held != nil
        }
        if wait {
            await withCheckedContinuation { continuation in
                let still = lock.withLock { () -> Bool in
                    guard held != nil else { return false }
                    held?.append(continuation)
                    return true
                }
                if !still { continuation.resume() }
            }
        }
        if let refusing { throw refusing }
    }

    func updateProfile(_ update: ProfileUpdate) async throws -> Profile {
        try await call("profile")
        let image: String? = switch update.image {
        case .set?: "https://flux.test/api/profile-images/new.png"
        default: nil
        }
        return Profile(id: "me", username: update.username ?? "noah", email: nil, image: image, bannerCss: nil, status: "online")
    }

    func updateServer(serverId: String, name: String?, threadCleanup: Bool?) async throws -> Server {
        try await call("server")
        return try JSONDecoder().decode(Server.self, from: Data(#"{"id":"s","name":"\#(name ?? "flux")","ownerId":"maya"}"#.utf8))
    }

    func leaveServer(serverId: String) async throws { try await call("leave") }

    func createChannel(serverId: String, name: String, type: ChannelKind, parentId: String?) async throws -> Channel {
        try await call("create \(name)")
        return Channel(id: "new-\(name)", serverId: serverId, name: name, type: type, parentId: parentId, position: 9)
    }

    func createRoom(serverId: String, name: String) async throws -> Channel {
        try await call("room \(name)")
        return Channel(id: "room-\(name)", serverId: serverId, name: name, type: .voice, isRoom: true)
    }

    func updateChannel(serverId: String, channelId: String, name: String?, bitrate: Int?, isLocked: Bool?) async throws -> Channel {
        try await call("update \(channelId)")
        return Channel(id: channelId, serverId: serverId, name: name ?? "x", type: .text)
    }

    func deleteChannel(serverId: String, channelId: String) async throws { try await call("delete \(channelId)") }

    private(set) var reordered: [ReorderItem] = []

    func reorderChannels(serverId: String, items: [ReorderItem]) async throws {
        try await call("reorder")
        reordered = items
    }

    func setNickname(serverId: String, userId: String, nickname: String?) async throws -> String? {
        try await call("nickname \(userId)")
        return nickname
    }

    func removeMember(serverId: String, userId: String) async throws { try await call("remove \(userId)") }
    func updateMemberRole(userId: String, role: String) async throws { try await call("role \(userId) \(role)") }

    func setVoiceModeration(serverId: String, userId: String, muted: Bool, deafened: Bool) async throws {
        try await call("voice \(userId) \(muted) \(deafened)")
    }

    func saveNotificationSettings(_ settings: NotificationSettings) async throws { try await call("notifications") }

    func createEmoji(serverId: String, name: String, attachmentId: String) async throws -> CustomEmoji {
        try await call("emoji \(name)")
        return CustomEmoji(id: "e-\(name)", serverId: serverId, name: name, attachmentId: attachmentId, filename: "e.png")
    }

    func deleteEmoji(serverId: String, emojiId: String) async throws { try await call("delete emoji \(emojiId)") }

    func createSticker(serverId: String, name: String, attachmentId: String) async throws -> Sticker {
        try await call("sticker \(name)")
        return Sticker(id: "st-1", name: name, attachmentId: attachmentId, filename: "s.png", contentType: "image/png", width: 64, height: 64)
    }

    func renameSticker(serverId: String, stickerId: String, name: String) async throws -> Sticker {
        try await call("rename sticker \(name)")
        return Sticker(id: stickerId, name: name, attachmentId: "a", filename: "s.png", contentType: "image/png", width: 64, height: 64)
    }

    func deleteSticker(serverId: String, stickerId: String) async throws { try await call("delete sticker \(stickerId)") }
}

@MainActor
@Suite struct ManagementTests {
    func setUp() async -> (ChatStore, FakeManagement, Management) {
        let store = ChatStore(me: User(id: "me", username: "noah"), service: FakeService(), gateway: FakeGateway())
        await store.load()
        let service = FakeManagement()
        return (store, service, Management(chat: store, service: service))
    }

    @Test func aNicknameShowsAtOnceAndGoesBackWhenRefused() async throws {
        let (store, service, manage) = await setUp()
        service.hold()
        let saving = Task { try await manage.setNickname("me", to: "  Noah S  ") }
        #expect(await eventually { service.calls == ["nickname me"] })
        #expect(store.members["me"]?.nickname == "Noah S", "it shows before the server answers")
        service.release()
        try await saving.value
        #expect(store.displayName(of: "me") == "Noah S")

        service.refusing = APIError(status: 403, message: "Only the owner can change their nickname")
        await #expect(throws: ManagementError("Only the owner can change their nickname.")) {
            try await manage.setNickname("me", to: "Someone else")
        }
        #expect(store.members["me"]?.nickname == "Noah S", "put back as it was")

        // Empty goes back to the username; a bad one never reaches the server.
        service.refusing = nil
        try await manage.setNickname("me", to: "   ")
        #expect(store.members["me"]?.nickname == nil)
        await #expect(throws: ManagementError("Nickname must be at most 32 characters.")) {
            try await manage.setNickname("me", to: String(repeating: "x", count: 33))
        }
        #expect(service.calls.count == 3)
    }

    @Test func removingSomeoneTakesThemOffTheListUnlessTheServerRefuses() async throws {
        let (store, service, manage) = await setUp()
        service.refusing = APIError(status: 403, message: "Only the owner can remove an admin")
        await #expect(throws: ManagementError("Only the owner can remove an admin.")) { try await manage.remove("maya") }
        #expect(store.members["maya"] != nil)
        service.refusing = nil
        try await manage.remove("maya")
        #expect(store.members["maya"] == nil)
    }

    @Test func aRoleChangeRollsBack() async throws {
        let (store, service, manage) = await setUp()
        try await manage.setRole("me", to: "admin")
        #expect(store.members["me"]?.role == "admin")
        #expect(store.myRole == "admin")
        service.refusing = APIError(status: 403, message: "Only the owner can demote this admin")
        await #expect(throws: ManagementError.self) { try await manage.setRole("me", to: "member") }
        #expect(store.members["me"]?.role == "admin")
    }

    @Test func renamingAChannelShowsAtOnceAndAnErrorSaysWhy() async throws {
        let (store, service, manage) = await setUp()
        try await manage.renameChannel("general", to: "lobby")
        #expect(store.channel("general")?.name == "lobby")
        service.refusing = APIError(status: 500, message: nil)
        await #expect(throws: ManagementError("Couldn't rename the channel.")) { try await manage.renameChannel("general", to: "hall") }
        #expect(store.channel("general")?.name == "lobby")
        // The server's rule, before it is asked.
        await #expect(throws: ManagementError("Channel name can only contain lowercase letters, numbers, hyphens, and underscores.")) {
            try await manage.renameChannel("general", to: "Big Hall")
        }
        #expect(service.calls == ["update general", "update general"])
    }

    @Test func aNewChannelIsListedOnceTheServerMadeIt() async throws {
        let (store, service, manage) = await setUp()
        let made = try await manage.createChannel("ideas", type: .text, parentId: "projects")
        #expect(store.channel(made.id)?.parentId == "projects")
        // The gateway's copy of it changes nothing.
        store.handle(.channelCreated(made))
        #expect(store.channels.filter { $0.id == made.id }.count == 1)
        service.refusing = APIError(status: 403, message: "Insufficient permissions")
        await #expect(throws: ManagementError("Insufficient permissions.")) { try await manage.createChannel("more", type: .text, parentId: nil) }
        #expect(store.channel("new-more") == nil)
    }

    @Test func deletingACategoryTakesWhatIsInIt() async throws {
        let (store, _, manage) = await setUp()
        try await manage.deleteChannel("projects")
        #expect(store.channel("projects") == nil)
        #expect(store.channel("builds") == nil)
        #expect(store.channel("general") != nil)
    }

    @Test func aReorderShowsAtOnceAndGoesBackWhenRefused() async throws {
        let (store, service, manage) = await setUp()
        // general under projects, after builds.
        let rows = store.channelRows.map(\.channel.id)
        #expect(rows == ["general", "projects", "builds"])
        let items = ChannelReorder.move(store.channels, from: 0, to: 3)
        try await manage.reorder(items)
        #expect(store.channelRows.map(\.channel.id) == ["projects", "builds", "general"])
        #expect(service.reordered == items)

        let before = store.channels
        service.refusing = APIError(status: 403, message: "Insufficient permissions")
        await #expect(throws: ManagementError.self) { try await manage.move("general", to: nil) }
        #expect(store.channels == before)
    }

    @Test func notificationSettingsGoBackWhenTheyCantBeSaved() async throws {
        let (store, service, manage) = await setUp()
        let next = store.notificationSettings.setting(.channel("general"), level: "all")
        try await manage.saveNotifications(next)
        #expect(store.notificationSettings.level(channel: "general", category: nil) == "all")
        service.refusing = APIError(status: 400, message: "A mute lasts until a time, or -1")
        await #expect(throws: ManagementError("A mute lasts until a time, or -1.")) {
            try await manage.saveNotifications(next.muting(.channel("general"), until: -1))
        }
        #expect(!store.notificationSettings.isMuted(channel: "general", category: nil))
    }

    @Test func theServerSettingsRollBack() async throws {
        let (store, service, manage) = await setUp()
        try await manage.renameServer("  Athion  ")
        #expect(store.community?.name == "Athion")
        try await manage.setThreadCleanup(false)
        #expect(store.community?.threadCleanup == false)
        service.refusing = APIError(status: 403, message: "Insufficient permissions")
        await #expect(throws: ManagementError.self) { try await manage.renameServer("Other") }
        await #expect(throws: ManagementError.self) { try await manage.setThreadCleanup(true) }
        #expect(store.community?.name == "Athion")
        #expect(store.community?.threadCleanup == false)
        await #expect(throws: ManagementError("Server name is required.")) { try await manage.renameServer("  ") }
    }

    @Test func aProfileUpdateComesFromTheServersAnswer() async throws {
        let (store, service, manage) = await setUp()
        try await manage.updateProfile(ProfileUpdate(username: "noah2", image: .set("data:image/png;base64,AA==")))
        #expect(store.members["me"]?.username == "noah2")
        #expect(store.members["me"]?.image == "https://flux.test/api/profile-images/new.png")
        service.refusing = APIError(status: 409, message: "Username already taken")
        await #expect(throws: ManagementError("Username already taken.")) { try await manage.updateProfile(ProfileUpdate(username: "maya")) }
        #expect(store.members["me"]?.username == "noah2")
        await #expect(throws: ManagementError("Username must be 2-32 characters.")) { try await manage.updateProfile(ProfileUpdate(username: "n")) }
    }

    @Test func statusNeedsTheGateway() async throws {
        let gateway = FakeGateway()
        let store = ChatStore(me: User(id: "me", username: "noah"), service: FakeService(), gateway: gateway)
        await store.load()
        let manage = Management(chat: store, service: FakeManagement())
        try manage.setStatus("dnd")
        #expect(store.myStatus == "dnd")
        #expect(gateway.sent.last == .updateStatus(status: "dnd"))
        gateway.isConnected = false
        #expect(throws: ManagementError.self) { try manage.setStatus("idle") }
        #expect(store.myStatus == "dnd")
    }

    @Test func emojiAndStickers() async throws {
        let (store, service, manage) = await setUp()
        try await manage.addEmoji("party_blob", attachmentId: "a1")
        #expect(store.customEmojis.map(\.name) == ["party_blob"])
        await #expect(throws: ManagementError("Names are 1 to 32 letters, numbers and underscores.")) {
            try await manage.addEmoji("party blob", attachmentId: "a1")
        }
        service.refusing = APIError(status: 403, message: "Insufficient permissions")
        await #expect(throws: ManagementError.self) { try await manage.deleteEmoji("e-party_blob") }
        #expect(store.customEmojis.count == 1)
        service.refusing = nil
        try await manage.deleteEmoji("e-party_blob")
        #expect(store.customEmojis.isEmpty)

        try await manage.addSticker("  happy   cat ", attachmentId: "a2")
        #expect(store.stickers["st-1"]?.name == "happy cat")
        service.refusing = APIError(status: 409, message: "There is already a sticker named sad cat")
        await #expect(throws: ManagementError("There is already a sticker named sad cat.")) { try await manage.renameSticker("st-1", to: "sad cat") }
        #expect(store.stickers["st-1"]?.name == "happy cat")
        service.refusing = nil
        try await manage.deleteSticker("st-1")
        #expect(store.stickers["st-1"] == nil)
    }

    @Test func gatewayEventsKeepNicknamesLocksAndCleanupCurrent() async {
        let (store, _, _) = await setUp()
        store.handle(ServerEvent.decode(#"{"type":"member_nickname_updated","serverId":"s","userId":"maya","nickname":"May"}"#))
        #expect(store.members["maya"]?.nickname == "May")
        store.handle(ServerEvent.decode(#"{"type":"member_nickname_updated","serverId":"s","userId":"maya","nickname":null}"#))
        #expect(store.members["maya"]?.nickname == nil)
        store.handle(ServerEvent.decode(#"{"type":"room_lock_toggled","channelId":"room","serverId":"s","isLocked":true}"#))
        #expect(store.channel("room")?.isLocked == true)
        store.handle(ServerEvent.decode(#"{"type":"server_updated","serverId":"s","name":"Athion","threadCleanup":false}"#))
        #expect(store.community?.name == "Athion")
        #expect(store.community?.threadCleanup == false)
    }

    @Test func errorsAreSaidPlainly() {
        #expect(ManagementError.from(URLError(.notConnectedToInternet), fallback: "Couldn't save it.").message
            == "Couldn't save it. Check your connection and try again.")
        #expect(ManagementError.from(APIError(unreadable: "Couldn't read the answer to PUT /x: keyNotFound"), fallback: "Couldn't save it.").message
            == "Couldn't save it.")
        #expect(ManagementError.from(APIError(status: 502, message: nil), fallback: "Couldn't save it.").message == "Couldn't save it.")
    }
}

@Suite struct ProfileUpdateTests {
    @Test func picturesAreSetClearedOrLeftAlone() throws {
        func json(_ update: ProfileUpdate) throws -> String {
            let encoder = JSONEncoder()
            encoder.outputFormatting = .sortedKeys
            return String(decoding: try encoder.encode(update), as: UTF8.self)
        }
        #expect(try json(ProfileUpdate(username: "noah")) == #"{"username":"noah"}"#)
        #expect(try json(ProfileUpdate(image: .remove)) == #"{"image":null}"#)
        #expect(try json(ProfileUpdate(image: .set("data:x"), banner: .remove)) == #"{"bannerCss":null,"image":"data:x"}"#)
        // A move to the top says so: an absent parent would leave the channel where it was.
        let item = String(decoding: try JSONEncoder().encode(ReorderItem(id: "c", parentId: nil, position: 2)), as: UTF8.self)
        #expect(item.contains(#""parentId":null"#))
    }
}
