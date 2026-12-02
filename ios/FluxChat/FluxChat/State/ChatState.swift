import CryptoKit
import OSLog
import SwiftUI

/// Servers, channels, members, messages, typing, presence, reactions and DMs: what the REST API
/// loads and the gateway keeps current. One instance per signed-in session.
@MainActor
@Observable
final class ChatState {

    // MARK: - Server Data

    var servers: [Server] = []
    var selectedServerId: String?
    var channelsByServer: [String: [Channel]] = [:]
    var membersByServer: [String: [Member]] = [:]

    // MARK: - Active Channel

    var selectedChannelId: String?
    var messages: [Message] = []
    var hasMoreMessages = false
    var messageCursor: String?
    var isLoadingMessages = false

    // MARK: - Reactions: messageId -> [(emoji, [userId])]

    var reactions: [String: [(emoji: String, userIds: [String])]] = [:]

    // MARK: - Typing

    var typingUsers: [String: Set<String>] = [:]  // channelId -> userIds

    // MARK: - Presence

    var onlineUsers: Set<String> = []

    // MARK: - Voice State from WS

    var channelParticipants: [String: [VoiceParticipant]] = [:]

    // MARK: - Unread

    var unreadChannels: Set<String> = []

    // MARK: - DMs

    var dmChannels: [DMChannel] = []
    var selectedDMChannelId: String?
    var dmMessages: [DMMessage] = []

    // MARK: - Per-Channel Message Cache

    /// Stores messages, cursor, hasMore, and reactions per channel so switching
    /// back to a previously viewed channel is instant.
    private var channelMessageCache: [String: ChannelCache] = [:]

    private struct ChannelCache {
        var messages: [Message]
        var cursor: String?
        var hasMore: Bool
        var reactions: [String: [(emoji: String, userIds: [String])]]
    }

    private let socket: FluxWebSocket

    init(socket: FluxWebSocket) {
        self.socket = socket
    }

    /// The server dropped our subscriptions along with the old socket, and it re-sends presence
    /// for everyone online on connect, so start presence from scratch and resubscribe.
    func gatewayDidConnect() {
        onlineUsers = []
        if let channelId = selectedChannelId {
            socket.send(.joinChannel(channelId: channelId))
        }
        if let dmChannelId = selectedDMChannelId {
            socket.send(.joinDM(dmChannelId: dmChannelId))
        }
    }

    // =========================================================================
    // MARK: - Server & Channel Loading
    // =========================================================================

    /// Fetch all servers, then load channels and members for each.
    func loadServers() async {
        do {
            servers = try await ServerAPI.getServers()
        } catch {
            Logger.chat.error("Loading servers failed: \(error.localizedDescription, privacy: .public)")
            return
        }

        await withTaskGroup(of: Void.self) { group in
            for server in servers {
                group.addTask { await self.loadChannels(serverId: server.id) }
                group.addTask { await self.loadMembers(serverId: server.id) }
            }
        }

        if selectedServerId == nil, let first = servers.first {
            selectServer(first.id)
        }
    }

    func loadChannels(serverId: String) async {
        do {
            let channels = try await ServerAPI.getChannels(serverId: serverId)
            channelsByServer[serverId] = channels.sorted { $0.position < $1.position }
        } catch {
            Logger.chat.error("Loading channels failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func loadMembers(serverId: String) async {
        do {
            membersByServer[serverId] = try await ServerAPI.getMembers(serverId: serverId)
        } catch {
            Logger.chat.error("Loading members failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func selectServer(_ serverId: String) {
        guard serverId != selectedServerId else { return }

        saveCurrentChannelToCache()
        selectedServerId = serverId
        selectedChannelId = nil
        messages = []
        reactions = [:]
        hasMoreMessages = false
        messageCursor = nil
    }

    func selectChannel(_ channelId: String) async {
        guard channelId != selectedChannelId else { return }

        if let old = selectedChannelId {
            socket.send(.leaveChannel(channelId: old))
        }
        saveCurrentChannelToCache()

        if let cached = channelMessageCache[channelId] {
            selectedChannelId = channelId
            messages = cached.messages
            messageCursor = cached.cursor
            hasMoreMessages = cached.hasMore
            reactions = cached.reactions
            unreadChannels.remove(channelId)
        } else {
            selectedChannelId = channelId
            messages = []
            reactions = [:]
            hasMoreMessages = false
            messageCursor = nil
            unreadChannels.remove(channelId)
            await loadMessages(channelId: channelId)
        }

        socket.send(.joinChannel(channelId: channelId))
    }

    // MARK: - Cache Helpers

    private func saveCurrentChannelToCache() {
        guard let channelId = selectedChannelId, !messages.isEmpty else { return }
        channelMessageCache[channelId] = ChannelCache(
            messages: messages,
            cursor: messageCursor,
            hasMore: hasMoreMessages,
            reactions: reactions
        )
    }

    // =========================================================================
    // MARK: - Messages
    // =========================================================================

    func loadMessages(channelId: String, cursor: String? = nil) async {
        guard !isLoadingMessages else { return }
        isLoadingMessages = true
        defer { isLoadingMessages = false }

        do {
            let page = try await MessageAPI.getMessages(channelId: channelId, cursor: cursor)

            let messageIds = page.items.map(\.id)
            var reactionMap: [String: [(emoji: String, userIds: [String])]] = [:]
            if !messageIds.isEmpty {
                reactionMap = Self.groupReactions(try await MessageAPI.getReactions(messageIds: messageIds))
            }

            if cursor == nil {
                messages = page.items.reversed()
            } else {
                messages = page.items.reversed() + messages
            }
            messageCursor = page.cursor
            hasMoreMessages = page.hasMore
            reactions.merge(reactionMap) { _, new in new }
        } catch {
            Logger.chat.error("Loading messages failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func loadMoreMessages() async {
        guard hasMoreMessages, !isLoadingMessages, let channelId = selectedChannelId else { return }
        await loadMessages(channelId: channelId, cursor: messageCursor)
    }

    /// The server rejects empty content, so an attachment-only message is sent as a single space.
    func sendMessage(_ text: String, channelId: String, attachmentIds: [String] = []) {
        let content = text.isEmpty && !attachmentIds.isEmpty ? " " : text
        guard !content.isEmpty else { return }
        socket.send(.sendMessage(
            channelId: channelId,
            content: content,
            attachmentIds: attachmentIds.isEmpty ? nil : attachmentIds
        ))
    }

    func editMessage(_ messageId: String, newText: String) {
        guard !newText.isEmpty else { return }
        socket.send(.editMessage(messageId: messageId, content: newText))
    }

    func deleteMessage(_ messageId: String) {
        socket.send(.deleteMessage(messageId: messageId))
    }

    // MARK: - Typing

    func startTyping(channelId: String) {
        socket.send(.typingStart(channelId: channelId))
    }

    func stopTyping(channelId: String) {
        socket.send(.typingStop(channelId: channelId))
    }

    // MARK: - Reactions

    func addReaction(messageId: String, emoji: String) {
        socket.send(.addReaction(messageId: messageId, emoji: emoji))
    }

    func removeReaction(messageId: String, emoji: String) {
        socket.send(.removeReaction(messageId: messageId, emoji: emoji))
    }

    // =========================================================================
    // MARK: - DMs
    // =========================================================================

    func loadDMChannels() async {
        do {
            dmChannels = try await DMAPI.getDMChannels()
        } catch {
            Logger.chat.error("Loading DM channels failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func selectDM(_ dmChannelId: String) async {
        if let old = selectedDMChannelId {
            socket.send(.leaveDM(dmChannelId: old))
        }
        selectedDMChannelId = dmChannelId
        dmMessages = []

        do {
            dmMessages = try await DMAPI.getDMMessages(dmChannelId: dmChannelId).items.reversed()
        } catch {
            Logger.chat.error("Loading DM messages failed: \(error.localizedDescription, privacy: .public)")
        }

        socket.send(.joinDM(dmChannelId: dmChannelId))
    }

    func sendDM(_ plaintext: String, dmChannelId: String, key: SymmetricKey) {
        do {
            let ciphertext = try MessageCrypto.encrypt(plaintext, key: key)
            socket.send(.sendDM(dmChannelId: dmChannelId, ciphertext: ciphertext, mlsEpoch: 1))
        } catch {
            Logger.chat.error("Encrypting a DM failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    // =========================================================================
    // MARK: - Gateway Event Handlers
    // =========================================================================

    func handleNewMessage(_ event: MessageEvent) {
        var msg = event.message
        if let attachments = event.attachments, !attachments.isEmpty {
            msg.attachments = attachments
        }

        if msg.channelId == selectedChannelId {
            messages.append(msg)
        } else {
            unreadChannels.insert(msg.channelId)
            channelMessageCache[msg.channelId]?.messages.append(msg)
        }
    }

    func handleMessageEdit(_ event: MessageEditEvent) {
        guard let index = messages.firstIndex(where: { $0.id == event.messageId }) else { return }
        messages[index].content = event.content
        messages[index].editedAt = event.editedAt
    }

    func handleMessageDelete(_ event: MessageDeleteEvent) {
        messages.removeAll { $0.id == event.messageId }
        reactions.removeValue(forKey: event.messageId)
    }

    func handleTyping(_ event: TypingEvent) {
        if event.active {
            typingUsers[event.channelId, default: []].insert(event.userId)
            // Auto-remove after 3 seconds
            let channelId = event.channelId
            let userId = event.userId
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(3))
                self.typingUsers[channelId]?.remove(userId)
            }
        } else {
            typingUsers[event.channelId]?.remove(event.userId)
        }
    }

    /// Idle and do-not-disturb users are online too; only "offline" removes someone.
    func handlePresence(_ event: PresenceEvent) {
        if event.status == "offline" {
            onlineUsers.remove(event.userId)
        } else {
            onlineUsers.insert(event.userId)
        }
    }

    func handleVoiceState(_ event: VoiceStateEvent) {
        channelParticipants[event.channelId] = event.participants
    }

    func handleReactionAdd(_ event: ReactionEvent) {
        var groups = reactions[event.messageId] ?? []
        if let idx = groups.firstIndex(where: { $0.emoji == event.emoji }) {
            if !groups[idx].userIds.contains(event.userId) {
                groups[idx].userIds.append(event.userId)
            }
        } else {
            groups.append((emoji: event.emoji, userIds: [event.userId]))
        }
        reactions[event.messageId] = groups
    }

    func handleReactionRemove(_ event: ReactionEvent) {
        guard var groups = reactions[event.messageId] else { return }
        if let idx = groups.firstIndex(where: { $0.emoji == event.emoji }) {
            groups[idx].userIds.removeAll { $0 == event.userId }
            if groups[idx].userIds.isEmpty {
                groups.remove(at: idx)
            }
        }
        reactions[event.messageId] = groups.isEmpty ? nil : groups
    }

    func handleDMMessage(_ event: DMMessageEvent) {
        if event.message.dmChannelId == selectedDMChannelId {
            dmMessages.append(event.message)
        }
    }

    func handleMemberJoined(_ event: MemberJoinedEvent) {
        let member = Member(userId: event.userId, username: event.username, image: event.image)
        var members = membersByServer[event.serverId, default: []]
        if let index = members.firstIndex(where: { $0.userId == event.userId }) {
            members[index] = member
        } else {
            members.append(member)
        }
        membersByServer[event.serverId] = members
    }

    func handleMemberLeft(_ event: MemberLeftEvent) {
        membersByServer[event.serverId]?.removeAll { $0.userId == event.userId }
    }

    func handleProfileUpdate(_ event: ProfileUpdateEvent) {
        for (serverId, members) in membersByServer {
            guard let index = members.firstIndex(where: { $0.userId == event.userId }) else { continue }
            if let username = event.username {
                membersByServer[serverId]?[index].username = username
            }
            if let image = event.image {
                membersByServer[serverId]?[index].image = image
            }
        }
    }

    func handleChannelUpdate(_ event: ChannelUpdateEvent) {
        guard let name = event.name else { return }
        for (serverId, channels) in channelsByServer {
            if let index = channels.firstIndex(where: { $0.id == event.channelId }) {
                channelsByServer[serverId]?[index].name = name
            }
        }
    }

    func handleServerUpdated(_ event: ServerUpdatedEvent) {
        if let index = servers.firstIndex(where: { $0.id == event.serverId }) {
            servers[index].name = event.name
        }
    }

    // =========================================================================
    // MARK: - Helpers
    // =========================================================================

    /// Look up a member's username across all servers.
    func username(for userId: String) -> String {
        for members in membersByServer.values {
            if let member = members.first(where: { $0.userId == userId }) {
                return member.username
            }
        }
        return "Unknown"
    }

    /// Look up a member by userId in the current server.
    func member(for userId: String) -> Member? {
        guard let serverId = selectedServerId else { return nil }
        return membersByServer[serverId]?.first { $0.userId == userId }
    }

    /// Group a flat list of Reaction objects into a per-message dictionary.
    private static func groupReactions(
        _ reactions: [Reaction]
    ) -> [String: [(emoji: String, userIds: [String])]] {
        var result: [String: [(emoji: String, userIds: [String])]] = [:]
        for r in reactions {
            var groups = result[r.messageId] ?? []
            if let idx = groups.firstIndex(where: { $0.emoji == r.emoji }) {
                groups[idx].userIds.append(r.userId)
            } else {
                groups.append((emoji: r.emoji, userIds: [r.userId]))
            }
            result[r.messageId] = groups
        }
        return result
    }
}
