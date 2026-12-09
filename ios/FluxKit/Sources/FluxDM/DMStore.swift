import FluxChat
import FluxProtocol
import Foundation
import Observation

// Direct messages for the screens: the conversations, each opened one's history and its text as this
// phone decrypted it, sending, and what the gateway says (src/stores/dm/store.ts and events.ts). The
// text lives only here, in memory: DMs stay end-to-end encrypted everywhere else.

/// What the store reads from the server. `APIClient` in the app; a fake in tests.
public protocol DirectService: Sendable {
    func directConversations() async throws -> [DirectConversation]
    func createDirectConversation(with userId: String) async throws -> DirectConversation
    func directMessages(in conversationId: String, before cursor: String?) async throws -> DirectMessagesPage
    func directMessagesToSearch(in conversationId: String) async throws -> [DirectMessage]
    func readStates() async throws -> [ReadState]
}

extension APIClient: DirectService {}

/// One conversation's loaded messages, oldest first.
public struct DMHistory: Equatable, Sendable {
    public internal(set) var messages: [DirectMessage] = []
    public internal(set) var hasMore = false
    public internal(set) var cursor: String?
    public internal(set) var firstPage: LoadState = .loading
    public internal(set) var loadingOlder = false

    public init() {}
}

/// The newest message of a conversation, as the list shows it.
public struct DMPreview: Equatable, Sendable {
    public var messageId: String
    public var senderId: String
    public var text: String
    public var createdAt: String
}

@MainActor
@Observable
public final class DMStore {
    public let me: User
    public private(set) var conversations: [DirectConversation] = []
    public private(set) var loaded = false
    public private(set) var histories: [String: DMHistory] = [:]
    /// Decrypted text by message id.
    public private(set) var decrypted: [String: String] = [:]
    public private(set) var previews: [String: DMPreview] = [:]
    /// Unread messages per conversation (the server's read state, and what came since).
    public private(set) var unread: [String: Int] = [:]
    /// Every conversation's unread, for wherever the shell puts Messages.
    public var unreadTotal: Int { unread.values.reduce(0, +) }
    /// What went wrong sending in each conversation, in the desktop's words, until the next send.
    public private(set) var errors: [String: String] = [:]
    public private(set) var openId: String?
    public private(set) var searchResults: [DirectMessage]?

    @ObservationIgnored let service: any DirectService
    @ObservationIgnored weak var gateway: (any EventSending)?
    @ObservationIgnored public let keys: DMKeysModel
    /// Ids of DMs sent from here the server hasn't answered yet: a refusal names one.
    @ObservationIgnored private var unanswered: Set<String> = []
    @ObservationIgnored private var acked: [String: String] = [:]

    static let searchLimit = 50

    public init(me: User, service: any DirectService, gateway: any EventSending, keys: DMKeysModel) {
        self.me = me
        self.service = service
        self.gateway = gateway
        self.keys = keys
    }

    // MARK: The list

    public func conversation(_ id: String) -> DirectConversation? {
        conversations.first { $0.id == id }
    }

    /// Whether `dm` is this person's notes to themselves: the DM whose two people are both them.
    public func isNotes(_ dm: DirectConversation) -> Bool {
        dm.otherUser.id == me.id
    }

    /// Notes first, then the rest by their newest message.
    public var ordered: [DirectConversation] {
        let notes = conversations.filter(isNotes)
        let others = conversations.filter { !isNotes($0) }.sorted { a, b in
            let at = previews[a.id]?.createdAt ?? a.createdAt ?? ""
            let bt = previews[b.id]?.createdAt ?? b.createdAt ?? ""
            return at == bt ? a.id < b.id : at > bt
        }
        return notes + others
    }

    /// The conversations, their read state and each one's newest message, decrypted here.
    public func load() async {
        let known = Set(conversations.map(\.id))
        guard let fetched = try? await service.directConversations() else { return }
        // A DM made while this was asked keeps its place.
        conversations = fetched + conversations.filter { c in !known.contains(c.id) && !fetched.contains { $0.id == c.id } }
        loaded = true
        if let states = try? await service.readStates() {
            for state in states where conversations.contains(where: { $0.id == state.channelId }) {
                unread[state.channelId] = state.channelId == openId ? 0 : state.mentions
            }
        }
        for dm in conversations where isNotes(dm) { unread[dm.id] = 0 }
        await withTaskGroup(of: Void.self) { group in
            for dm in conversations { group.addTask { await self.loadPreview(dm) } }
        }
    }

    private func loadPreview(_ dm: DirectConversation) async {
        if dm.id == openId, let newest = histories[dm.id]?.messages.last {
            await preview(newest, in: dm)
            return
        }
        guard let page = try? await service.directMessages(in: dm.id, before: nil), let newest = page.items.last else { return }
        await preview(newest, in: dm)
    }

    private func preview(_ message: DirectMessage, in dm: DirectConversation) async {
        let text = await text(of: message, in: dm)
        if let current = previews[dm.id], current.createdAt > message.createdAt { return }
        previews[dm.id] = DMPreview(messageId: message.id, senderId: message.senderId, text: text, createdAt: message.createdAt)
    }

    /// The conversation with `userId` (made the first time; with this person's own id, their notes).
    public func openConversation(with userId: String) async -> DirectConversation? {
        if let existing = conversations.first(where: { $0.otherUser.id == userId }) { return existing }
        guard let made = try? await service.createDirectConversation(with: userId) else { return nil }
        if !conversations.contains(where: { $0.id == made.id }) { conversations.append(made) }
        return made
    }

    // MARK: A conversation

    /// Subscribed first, then the newest page: nothing sent in between is missed.
    public func open(_ dmChannelId: String) async {
        if let previous = openId, previous != dmChannelId { gateway?.send(.leaveDM(dmChannelId: previous)) }
        openId = dmChannelId
        searchResults = nil
        gateway?.send(.joinDM(dmChannelId: dmChannelId))
        if histories[dmChannelId] == nil { histories[dmChannelId] = DMHistory() }
        if histories[dmChannelId]?.messages.isEmpty == true { histories[dmChannelId]?.firstPage = .loading }
        do {
            let page = try await service.directMessages(in: dmChannelId, before: nil)
            var history = histories[dmChannelId] ?? DMHistory()
            let pageIds = Set(page.items.map(\.id))
            // What came over the gateway while it loaded stays.
            let arrived = history.messages.filter { !pageIds.contains($0.id) && $0.createdAt > (page.items.last?.createdAt ?? "") }
            history.messages = Self.once(page.items + arrived)
            history.hasMore = page.hasMore
            history.cursor = page.cursor
            history.firstPage = .loaded
            histories[dmChannelId] = history
            await decrypt(history.messages, in: dmChannelId)
        } catch {
            if histories[dmChannelId]?.messages.isEmpty ?? true { histories[dmChannelId]?.firstPage = .failed("Couldn't load messages.") }
        }
        markRead(dmChannelId)
        if let dm = conversation(dmChannelId), !isNotes(dm) { await keys.receiveShares(dm.id, dm.otherUser.id) }
    }

    public func close(_ dmChannelId: String) {
        guard openId == dmChannelId else { return }
        gateway?.send(.leaveDM(dmChannelId: dmChannelId))
        openId = nil
        searchResults = nil
    }

    public func loadOlder(_ dmChannelId: String) async {
        guard let history = histories[dmChannelId], history.hasMore, !history.loadingOlder else { return }
        histories[dmChannelId]?.loadingOlder = true
        defer { histories[dmChannelId]?.loadingOlder = false }
        guard let page = try? await service.directMessages(in: dmChannelId, before: history.cursor) else { return }
        guard var current = histories[dmChannelId] else { return }
        let have = Set(current.messages.map(\.id))
        current.messages = Self.once(page.items.filter { !have.contains($0.id) }) + current.messages
        current.hasMore = page.hasMore
        current.cursor = page.cursor
        histories[dmChannelId] = current
        await decrypt(page.items, in: dmChannelId)
    }

    /// A message id is shown once, wherever the server repeats it.
    static func once(_ messages: [DirectMessage]) -> [DirectMessage] {
        var seen = Set<String>()
        return messages.filter { seen.insert($0.id).inserted }
    }

    /// Read to the newest message: on the server too, so the other devices clear.
    public func markRead(_ dmChannelId: String) {
        unread[dmChannelId] = 0
        guard let newest = histories[dmChannelId]?.messages.last, acked[dmChannelId] != newest.id,
              let gateway, gateway.isConnected else { return }
        if gateway.send(.ack(channelId: dmChannelId, messageId: newest.id)) { acked[dmChannelId] = newest.id }
    }

    /// Decrypts again what is open (new keys: this phone unlocked, a re-share arrived, someone's key changed).
    public func decryptAgain() async {
        guard let openId, let history = histories[openId] else { return }
        await decrypt(history.messages + (searchResults ?? []), in: openId)
        if let dm = conversation(openId), let newest = history.messages.last { await preview(newest, in: dm) }
    }

    /// The previews again, after the keys changed (unlocking opens what showed locked).
    public func previewAgain() async {
        await withTaskGroup(of: Void.self) { group in
            for dm in conversations {
                guard let id = previews[dm.id]?.messageId,
                      let message = histories[dm.id]?.messages.first(where: { $0.id == id }) else {
                    group.addTask { await self.loadPreview(dm) }
                    continue
                }
                group.addTask { await self.preview(message, in: dm) }
            }
        }
    }

    private func decrypt(_ messages: [DirectMessage], in dmChannelId: String) async {
        guard let dm = conversation(dmChannelId) else { return }
        for message in messages { decrypted[message.id] = await text(of: message, in: dm) }
    }

    func text(of message: DirectMessage, in dm: DirectConversation) async -> String {
        await keys.decrypt(dm.id, dm.otherUser.id, SealedMessage(message))
    }

    // MARK: Sending

    /// Seals and sends `text` to the conversation. False when it wasn't sent (the reason in `errors`).
    @discardableResult
    public func send(_ text: String, to dmChannelId: String) async -> Bool {
        // Sealed as typed, as the desktop seals it; only nothing but whitespace isn't sent.
        let content = text
        guard !JS.trim(content).isEmpty, let dm = conversation(dmChannelId) else { return false }
        guard keys.mode != .starting else {
            errors[dmChannelId] = "Encryption keys not available. Try reinitializing encryption."
            return false
        }
        guard let gateway, gateway.isConnected else { return false }
        let ciphertext: String
        do {
            ciphertext = try await keys.encrypt(dmChannelId, dm.otherUser.id, content)
        } catch {
            // The account's own refusals say why; anything else, as the desktop, says it failed.
            let plain: Set<DMKeyError> = [.locked, .sendHeld, .keyOutOfDate, .serverTooOld, .removalLost, .notesNeedKeys, .serverBehind,
                                          .notSealed(serverBehind: true), .notSealed(serverBehind: false)]
            if let refusal = error as? DMKeyError, plain.contains(refusal) {
                errors[dmChannelId] = refusal.localizedDescription
            } else {
                errors[dmChannelId] = "Failed to encrypt message. Try reinitializing encryption."
            }
            return false
        }
        errors[dmChannelId] = nil
        // DMs don't use MLS; the epoch is always 1. A v2 message is stored under the id it names.
        let id = DMMessageCrypto.header(ciphertext)?.id
        guard gateway.send(.sendDM(dmChannelId: dmChannelId, ciphertext: ciphertext, id: id)) else { return false }
        if let id {
            unanswered.insert(id)
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(60))
                self?.unanswered.remove(id)
            }
        }
        return true
    }

    /// A reply: a quote of the original's first line, then the text, as the desktop sends them.
    @discardableResult
    public func reply(_ text: String, to original: DirectMessage, author: String, memberNames: Set<String>) async -> Bool {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty else { return false }
        let quoted = Replies.compose(author: author, original: decrypted[original.id] ?? "", body: body, ping: false, memberNames: memberNames)
        return await send(quoted, to: original.dmChannelId)
    }

    public func clearError(_ dmChannelId: String) {
        errors[dmChannelId] = nil
    }

    /// Retry: everyone's keys fetched again and a start from the server, then what is open
    /// decrypted again (src/stores/dm/store.ts retryEncryptionSetup).
    public func retryEncryptionSetup(_ dmChannelId: String) async {
        errors[dmChannelId] = nil
        await keys.retry()
        if keys.mode == .starting {
            errors[dmChannelId] = "Encryption setup failed. Please restart the app."
            return
        }
        await decryptAgain()
    }

    // MARK: Search

    /// Matches the newest 500 messages' text on this phone: the words aren't sent.
    public func search(_ query: String, in dmChannelId: String) async {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty, let dm = conversation(dmChannelId) else { return }
        guard let items = try? await service.directMessagesToSearch(in: dmChannelId) else {
            searchResults = []
            return
        }
        var matches: [DirectMessage] = []
        for message in items {
            let text = await self.text(of: message, in: dm)
            if text.lowercased().contains(needle) {
                matches.append(message)
                decrypted[message.id] = text
                if matches.count >= Self.searchLimit { break }
            }
        }
        if openId == dmChannelId { searchResults = matches }
    }

    public func clearSearch() {
        searchResults = nil
    }

    // MARK: The gateway

    public func gatewayConnected() {
        if let openId { gateway?.send(.joinDM(dmChannelId: openId)) }
        Task {
            await keys.initialize()
            await load()
            await decryptAgain()
        }
    }

    public func handle(_ event: ServerEvent) {
        switch event {
        case .dm(.message(let message)):
            unanswered.remove(message.id)
            Task { await receive(message) }
        case .dm(.keyChanged(let userId)):
            keys.theirKeyChanged(userId)
        case .dm(.keyBackupChanged(let version)):
            keys.backupChanged(version)
        case .dm(.keyShare(let dmChannelId)):
            if let dm = conversation(dmChannelId) { Task { await keys.receiveShares(dm.id, dm.otherUser.id) } }
        case let .readState(channelId, _, _):
            if conversation(channelId) != nil { unread[channelId] = 0 }
        default:
            break
        }
    }

    /// The server didn't take a DM sent from here: said in its conversation, never shown as sent.
    public func refused(_ message: String, nonce: String?) {
        guard let nonce, unanswered.remove(nonce) != nil else { return }
        if let openId { errors[openId] = message }
    }

    private func receive(_ message: DirectMessage) async {
        if conversation(message.dmChannelId) == nil { await load() }
        guard let dm = conversation(message.dmChannelId) else { return }
        if var history = histories[message.dmChannelId] {
            guard !history.messages.contains(where: { $0.id == message.id }) else { return }
            history.messages.append(message)
            histories[message.dmChannelId] = history
        }
        let text = await self.text(of: message, in: dm)
        decrypted[message.id] = text
        await preview(message, in: dm)
        guard message.senderId != me.id, !isNotes(dm) else { return }
        if message.dmChannelId == openId {
            markRead(message.dmChannelId)
        } else {
            unread[message.dmChannelId, default: 0] += 1
        }
    }
}
