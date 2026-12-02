import CryptoKit
import OSLog
import SwiftUI

/// Servers, channels, members, messages, typing, presence, reactions and DMs: what the REST API
/// loads and the gateway keeps current. One instance per signed-in session.
@MainActor
@Observable
final class ChatState {
    // MARK: Servers

    var servers: [Server] = []
    var selectedServerId: String?
    var channelsByServer: [String: [Channel]] = [:]
    var membersByServer: [String: [Member]] = [:]
    var onlineUsers: Set<String> = []
    var channelParticipants: [String: [VoiceParticipant]] = [:]
    var unreadChannels: Set<String> = []

    // MARK: Selected channel

    var selectedChannelId: String?
    /// Oldest first.
    var messages: [Message] = []
    var hasMoreMessages = false
    var reactions: [String: [ReactionGroup]] = [:]
    /// User ids typing, keyed by channel id.
    var typingUsers: [String: Set<String>] = [:]

    var isLoadingMessages: Bool {
        selectedChannelId.map { pendingLoads[$0, default: 0] > 0 } ?? false
    }

    var selectedChannel: Channel? {
        guard let serverId = selectedServerId, let channelId = selectedChannelId else { return nil }
        return channelsByServer[serverId]?.first { $0.id == channelId }
    }

    // MARK: DMs

    var dmChannels: [DMChannel] = []
    var selectedDMChannelId: String?
    /// Oldest first.
    var dmMessages: [DMMessage] = []

    // MARK: Private

    /// What a channel looked like when the user left it, shown instantly on return while the
    /// newest page reloads (messages sent meanwhile never reach an unsubscribed client).
    private struct ChannelSnapshot {
        var messages: [Message] = []
        var cursor: String?
        var hasMore = false
        var reactions: [String: [ReactionGroup]] = [:]
    }

    private var snapshots: [String: ChannelSnapshot] = [:]
    private var messageCursor: String?
    private var pendingLoads: [String: Int] = [:]
    private var typingExpiry: [String: Task<Void, Never>] = [:]
    private let socket: FluxWebSocket

    init(socket: FluxWebSocket) {
        self.socket = socket
    }

    /// The server dropped our subscriptions with the old socket and replays presence on connect,
    /// so start presence from scratch, resubscribe to what is open, and fetch what was sent there
    /// while the socket was down (on a phone, typically while the app was in the background).
    func gatewayDidConnect() {
        onlineUsers = []
        if let channelId = selectedChannelId {
            socket.send(.joinChannel(channelId: channelId))
            Task { await loadLatestMessages(channelId: channelId) }
        }
        if let dmChannelId = selectedDMChannelId {
            socket.send(.joinDM(dmChannelId: dmChannelId))
            Task { await loadLatestDMs(dmChannelId: dmChannelId) }
        }
    }

    // MARK: - Servers and channels

    /// Loads every server with its channels and members, then selects the first server.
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
        snapshotSelectedChannel()
        selectedServerId = serverId
        selectedChannelId = nil
        showHistory(ChannelSnapshot())
    }

    func selectChannel(_ channelId: String) async {
        guard channelId != selectedChannelId else { return }

        if let previous = selectedChannelId {
            socket.send(.leaveChannel(channelId: previous))
        }
        snapshotSelectedChannel()

        selectedChannelId = channelId
        unreadChannels.remove(channelId)
        showHistory(snapshots[channelId] ?? ChannelSnapshot())

        // Subscribe before fetching so nothing sent in between is missed.
        socket.send(.joinChannel(channelId: channelId))
        await loadLatestMessages(channelId: channelId)
    }

    // MARK: - Messages

    func loadMoreMessages() async {
        guard let channelId = selectedChannelId, let cursor = messageCursor,
              hasMoreMessages, !isLoadingMessages else { return }

        guard let page = await fetchPage(channelId: channelId, cursor: cursor),
              channelId == selectedChannelId else { return }

        let loadedIds = Set(messages.map(\.id))
        messages = page.messages.filter { !loadedIds.contains($0.id) } + messages
        messageCursor = page.cursor
        hasMoreMessages = page.hasMore
        reactions.merge(page.reactions) { _, new in new }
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

    func startTyping(channelId: String) {
        socket.send(.typingStart(channelId: channelId))
    }

    func stopTyping(channelId: String) {
        socket.send(.typingStop(channelId: channelId))
    }

    func addReaction(messageId: String, emoji: String) {
        socket.send(.addReaction(messageId: messageId, emoji: emoji))
    }

    func removeReaction(messageId: String, emoji: String) {
        socket.send(.removeReaction(messageId: messageId, emoji: emoji))
    }

    // MARK: - DMs

    func loadDMChannels() async {
        do {
            dmChannels = try await DMAPI.getDMChannels()
        } catch {
            Logger.chat.error("Loading DM channels failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func selectDM(_ dmChannelId: String) async {
        if let previous = selectedDMChannelId {
            socket.send(.leaveDM(dmChannelId: previous))
        }
        selectedDMChannelId = dmChannelId
        dmMessages = []
        socket.send(.joinDM(dmChannelId: dmChannelId))
        await loadLatestDMs(dmChannelId: dmChannelId)
    }

    func sendDM(_ plaintext: String, dmChannelId: String, key: SymmetricKey) {
        do {
            let ciphertext = try MessageCrypto.encrypt(plaintext, key: key)
            socket.send(.sendDM(dmChannelId: dmChannelId, ciphertext: ciphertext, mlsEpoch: 1))
        } catch {
            Logger.chat.error("Encrypting a DM failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    // MARK: - Gateway events

    func handleNewMessage(_ event: MessageEvent) {
        var message = event.message
        if let attachments = event.attachments, !attachments.isEmpty {
            message.attachments = attachments
        }

        if message.channelId == selectedChannelId {
            guard !messages.contains(where: { $0.id == message.id }) else { return }
            messages.append(message)
        } else {
            unreadChannels.insert(message.channelId)
            snapshots[message.channelId]?.messages.append(message)
        }
    }

    func handleMessageEdit(_ event: MessageEditEvent) {
        guard let index = messages.firstIndex(where: { $0.id == event.messageId }) else { return }
        messages[index].content = event.content
        messages[index].editedAt = event.editedAt
    }

    func handleMessageDelete(_ event: MessageDeleteEvent) {
        messages.removeAll { $0.id == event.messageId }
        reactions[event.messageId] = nil
    }

    /// A typing user disappears after 3 seconds without a fresh event, in case the stop is lost.
    func handleTyping(_ event: TypingEvent) {
        let key = "\(event.channelId)/\(event.userId)"
        typingExpiry[key]?.cancel()
        typingExpiry[key] = nil

        guard event.active else {
            typingUsers[event.channelId]?.remove(event.userId)
            return
        }
        typingUsers[event.channelId, default: []].insert(event.userId)
        typingExpiry[key] = Task {
            try? await Task.sleep(for: .seconds(3))
            guard !Task.isCancelled else { return }
            typingUsers[event.channelId]?.remove(event.userId)
            typingExpiry[key] = nil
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
        if let index = groups.firstIndex(where: { $0.emoji == event.emoji }) {
            if !groups[index].userIds.contains(event.userId) {
                groups[index].userIds.append(event.userId)
            }
        } else {
            groups.append(ReactionGroup(emoji: event.emoji, userIds: [event.userId]))
        }
        reactions[event.messageId] = groups
    }

    func handleReactionRemove(_ event: ReactionEvent) {
        guard var groups = reactions[event.messageId],
              let index = groups.firstIndex(where: { $0.emoji == event.emoji }) else { return }
        groups[index].userIds.removeAll { $0 == event.userId }
        if groups[index].userIds.isEmpty {
            groups.remove(at: index)
        }
        reactions[event.messageId] = groups.isEmpty ? nil : groups
    }

    func handleDMMessage(_ event: DMMessageEvent) {
        guard event.message.dmChannelId == selectedDMChannelId,
              !dmMessages.contains(where: { $0.id == event.message.id }) else { return }
        dmMessages.append(event.message)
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

    // MARK: - Lookups

    /// A member of the selected server, or of any other server the user shares with them.
    func member(for userId: String) -> Member? {
        if let serverId = selectedServerId,
           let member = membersByServer[serverId]?.first(where: { $0.userId == userId }) {
            return member
        }
        return membersByServer.values.lazy.compactMap { $0.first { $0.userId == userId } }.first
    }

    func username(for userId: String) -> String {
        member(for: userId)?.username ?? "Unknown"
    }

    // MARK: - Private

    private func snapshotSelectedChannel() {
        guard let channelId = selectedChannelId, !messages.isEmpty else { return }
        snapshots[channelId] = ChannelSnapshot(
            messages: messages,
            cursor: messageCursor,
            hasMore: hasMoreMessages,
            reactions: reactions
        )
    }

    private func showHistory(_ snapshot: ChannelSnapshot) {
        messages = snapshot.messages
        messageCursor = snapshot.cursor
        hasMoreMessages = snapshot.hasMore
        reactions = snapshot.reactions
    }

    /// Replaces the conversation with its newest page, keeping messages that arrived over the
    /// gateway while the request was in flight.
    private func loadLatestDMs(dmChannelId: String) async {
        let shownBeforeLoad = Set(dmMessages.map(\.id))
        do {
            let page = try await DMAPI.getDMMessages(dmChannelId: dmChannelId)
            guard dmChannelId == selectedDMChannelId else { return }
            let pageIds = Set(page.items.map(\.id))
            let arrivedDuringLoad = dmMessages.filter { !shownBeforeLoad.contains($0.id) && !pageIds.contains($0.id) }
            dmMessages = page.items + arrivedDuringLoad
        } catch {
            Logger.chat.error("Loading DM messages failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Replaces the channel's history with its newest page, keeping messages that arrived over
    /// the gateway while the request was in flight.
    private func loadLatestMessages(channelId: String) async {
        let shownBeforeLoad = Set(messages.map(\.id))
        guard let page = await fetchPage(channelId: channelId, cursor: nil),
              channelId == selectedChannelId else { return }

        let pageIds = Set(page.messages.map(\.id))
        let arrivedDuringLoad = messages.filter { !shownBeforeLoad.contains($0.id) && !pageIds.contains($0.id) }
        messages = page.messages + arrivedDuringLoad
        messageCursor = page.cursor
        hasMoreMessages = page.hasMore
        reactions.merge(page.reactions) { _, new in new }
    }

    private struct LoadedPage {
        let messages: [Message]
        let cursor: String?
        let hasMore: Bool
        let reactions: [String: [ReactionGroup]]
    }

    private func fetchPage(channelId: String, cursor: String?) async -> LoadedPage? {
        pendingLoads[channelId, default: 0] += 1
        defer { pendingLoads[channelId, default: 1] -= 1 }

        do {
            let page = try await MessageAPI.getMessages(channelId: channelId, cursor: cursor)
            let reactions = page.items.isEmpty
                ? []
                : try await MessageAPI.getReactions(messageIds: page.items.map(\.id))
            return LoadedPage(
                messages: page.items,
                cursor: page.cursor,
                hasMore: page.hasMore,
                reactions: ReactionGroup.byMessage(reactions)
            )
        } catch {
            Logger.chat.error("Loading messages failed: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }
}
