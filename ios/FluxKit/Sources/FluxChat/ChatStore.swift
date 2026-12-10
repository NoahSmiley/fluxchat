import Foundation
import Observation
import FluxProtocol

/// What the chat state reads from the server. `APIClient` in the app, a fake in tests.
public protocol ChatService: Sendable {
    func servers() async throws -> [Server]
    func channels(serverId: String) async throws -> [Channel]
    func members(serverId: String) async throws -> [Member]
    func customEmojis(serverId: String) async throws -> [CustomEmoji]
    func emojiFavorites() async throws -> EmojiFavorites
    func setStandardEmojiFavorite(_ emoji: String, favorite: Bool) async throws
    func setCustomEmojiFavorite(_ id: String, favorite: Bool) async throws
    func messages(channelId: String, before cursor: String?) async throws -> MessagesPage
    func stickers(serverId: String) async throws -> [Sticker]
    func readStates() async throws -> [ReadState]
    func notificationSettings() async throws -> StoredNotificationSettings
    func saveNotificationSettings(_ settings: NotificationSettings) async throws
    func messages(channelId: String, after createdAt: String) async throws -> MessagesPage
    func threads(serverId: String) async throws -> [ChatThread]
    func createThread(channelId: String, messageId: String, name: String?) async throws -> ChatThread
    func pins(channelId: String) async throws -> [Message]
    func messages(channelId: String, before cursor: String?, backTo: String) async throws -> MessagesPage
    func poll(messageId: String) async throws -> Poll
    func archivedThreads(serverId: String, channelId: String, before: String?, search: String?) async throws -> ThreadPage
    func followThread(_ id: String, follow: Bool) async throws
    func renameThread(_ id: String, to name: String) async throws -> ChatThread
    func deleteThread(_ id: String) async throws
}

/// What a test's fake service needn't say: nothing to read, and saving works.
extension ChatService {
    public func setStandardEmojiFavorite(_ emoji: String, favorite: Bool) async throws {}
    public func setCustomEmojiFavorite(_ id: String, favorite: Bool) async throws {}
    public func stickers(serverId: String) async throws -> [Sticker] { [] }
    public func readStates() async throws -> [ReadState] { [] }
    public func notificationSettings() async throws -> StoredNotificationSettings {
        StoredNotificationSettings(settings: .defaults, stored: false)
    }
    public func saveNotificationSettings(_ settings: NotificationSettings) async throws {}
    public func messages(channelId: String, after createdAt: String) async throws -> MessagesPage {
        MessagesPage(items: [], cursor: nil, hasMore: false)
    }
    public func threads(serverId: String) async throws -> [ChatThread] { [] }
    public func createThread(channelId: String, messageId: String, name: String?) async throws -> ChatThread {
        throw CancellationError()
    }
    public func pins(channelId: String) async throws -> [Message] { [] }
    public func messages(channelId: String, before cursor: String?, backTo: String) async throws -> MessagesPage {
        MessagesPage(items: [], cursor: nil, hasMore: false)
    }
    public func poll(messageId: String) async throws -> Poll { throw CancellationError() }
    public func archivedThreads(serverId: String, channelId: String, before: String?, search: String?) async throws -> ThreadPage {
        ThreadPage(items: [], cursor: nil, hasMore: false)
    }
    public func followThread(_ id: String, follow: Bool) async throws {}
    public func renameThread(_ id: String, to name: String) async throws -> ChatThread { throw CancellationError() }
    public func deleteThread(_ id: String) async throws {}
}

extension APIClient: ChatService {}

/// Where the chat state sends gateway events. `Gateway` in the app, a fake in tests.
@MainActor
public protocol EventSending: AnyObject {
    var isConnected: Bool { get }
    @discardableResult func send(_ event: ClientEvent) -> Bool
}

extension Gateway: EventSending {}

public enum LoadState: Equatable, Sendable {
    case loading
    case loaded
    case failed(String)
}

/// What is loaded of one channel: a run of its newest messages, oldest first, and their reactions.
public struct ChannelHistory: Equatable, Sendable {
    public internal(set) var messages: [Message] = []
    public internal(set) var reactions: [String: [ReactionGroup]] = [:]
    /// Older messages exist before the first loaded one.
    public internal(set) var hasMore = false
    public internal(set) var firstPage: LoadState = .loading
    public internal(set) var loadingOlder = false
    public internal(set) var olderFailed = false
    /// The socket dropped since this was loaded, so messages may be missing: opening it loads again.
    var stale = false

    public init() {}
}

/// The community as this person sees it: channels, members, and the history of the channels
/// they have opened, kept current by the gateway's events. History comes from REST; everything
/// after it from the gateway, merged by message id, so the two can overlap without a message
/// showing twice or going missing.
@MainActor
@Observable
public final class ChatStore {
    public let me: User
    public internal(set) var community: Server?
    public internal(set) var channels: [Channel] = []
    public internal(set) var members: [String: Member] = [:]
    public internal(set) var customEmojis: [CustomEmoji] = []
    /// The community's stickers, which `<sticker:ID>` messages show.
    public internal(set) var stickers: [String: Sticker] = [:] {
        // Server settings add, rename and delete here: the list keeps its order, new ones last.
        didSet {
            let kept = stickerList.compactMap { stickers[$0.id] }
            let known = Set(kept.map(\.id))
            stickerList = kept + stickers.values.filter { !known.contains($0.id) }.sorted { $0.id < $1.id }
        }
    }
    /// The same, in the order they were added, as the picker lists them.
    public private(set) var stickerList: [Sticker] = []
    /// Whether the set has come: until it has, the picker's Stickers tab says it is loading, or
    /// that it couldn't load, with a retry.
    public private(set) var stickersState: LoadState = .loading
    @ObservationIgnored private var loadingStickers = false
    @ObservationIgnored private var stickersAgain = false
    /// Where this person has read to, by channel: the server's, kept current by the gateway.
    public private(set) var readStates: [String: ReadState] = [:]
    public internal(set) var notificationSettings = NotificationSettings.defaults
    /// The newest message acknowledged in each channel, so each is sent once.
    @ObservationIgnored private var acked: [String: String] = [:]
    /// The standard emoji this person favorited, most recent first.
    public internal(set) var favoriteEmoji: [String] = []
    /// The community's emoji this person favorited, by id, most recent first.
    public internal(set) var favoriteCustomEmoji: [String] = []
    public private(set) var state: LoadState = .loading
    public internal(set) var histories: [String: ChannelHistory] = [:]
    public private(set) var presence: [String: String] = [:]
    /// The community's threads this phone knows: the active ones, and any met since.
    public internal(set) var threads: [String: ChatThread] = [:]
    /// The threads this person follows: a message in one marks it unread.
    public internal(set) var following: Set<String> = []
    /// Each channel's pinned messages as last asked for, the latest pin first.
    public internal(set) var pins: [String: PinList] = [:]
    /// One channel's archived threads, as the threads list pages through them.
    public internal(set) var archived: ArchivedThreads?
    /// A message to bring into view in its channel (from a pin, a search result, a reply's quote),
    /// once its history reaches back to it.
    public internal(set) var jumpTarget: JumpTarget?
    /// Each channel's read point as it was when it was opened, where its "New" divider goes:
    /// opening it reads it, so the divider can't follow the read state itself.
    public internal(set) var openedReadStates: [String: ReadState] = [:]
    /// Where the list was left in each channel, so coming back opens there.
    @ObservationIgnored public var scrollSpots: [String: ScrollSpot] = [:]
    @ObservationIgnored var jumps = 0
    /// The server's read states have come this session: until then what is shown is a snapshot's,
    /// which neither places a divider nor is acknowledged over.
    @ObservationIgnored private var readStatesLoaded = false
    /// The open channels whose divider was placed from the server's read state.
    @ObservationIgnored private var placedFromServer: Set<String> = []
    /// Who is in each voice channel and room, in the order they joined.
    public private(set) var voiceStates: [String: [VoiceParticipant]] = [:]
    public private(set) var isConnected = false
    /// What the server last refused, in its words ("Message too long"), until the next send.
    public internal(set) var notice: String?

    /// Something the screen couldn't do, said in the line above the field until the next send.
    public func report(_ problem: String) {
        notice = problem
    }
    /// Who is typing in each channel, other than this person, in the order they started.
    public private(set) var typing: [String: [String]] = [:]
    /// This person's own status (online, idle, dnd or invisible), as their own connections see it.
    public internal(set) var myStatus = "online"
    /// A channel was read up to a time (here, or on another device): the phone takes back the
    /// notifications that covers.
    @ObservationIgnored public var onRead: ((_ channelId: String, _ upTo: String?) -> Void)?

    @ObservationIgnored let service: any ChatService
    @ObservationIgnored weak var gateway: (any EventSending)?
    @ObservationIgnored private var subscribed: Set<String> = []
    @ObservationIgnored private var openChannelId: String?
    @ObservationIgnored private var loading = false
    @ObservationIgnored private var typingSentAt: [String: Date] = [:]

    public init(me: User, service: any ChatService, gateway: any EventSending) {
        self.me = me
        self.service = service
        self.gateway = gateway
    }

    /// Text channels and their categories, in the sidebar's order.
    public var channelRows: [ChannelRow] { ChannelTree.rows(channels) }

    /// Voice channels and rooms, as the desktop lists them under its channels: by position.
    public var rooms: [Channel] {
        channels.filter { $0.isRoom || $0.type == .voice }.sorted { $0.position < $1.position }
    }

    /// A text channel's active threads, oldest first: they keep their places as messages come.
    public func activeThreads(in channelId: String) -> [ChatThread] {
        threads.values.filter { $0.parentChannelId == channelId && !$0.archived }.sorted { $0.createdAt < $1.createdAt }
    }

    public func thread(_ id: String) -> ChatThread? { threads[id] }

    /// The thread a message started, as this phone last heard of it.
    public func thread(startedBy message: Message) -> ChatThread? {
        if let id = message.thread?.id, let known = threads[id] { return known }
        return message.thread ?? threads.values.first { $0.starterMessageId == message.id }
    }

    /// A channel's or a thread's name.
    public func placeName(_ id: String) -> String? {
        channel(id)?.name ?? threads[id]?.name
    }

    /// The channel on screen, if any.
    public var openChannel: String? { openChannelId }

    public func channel(_ id: String) -> Channel? { channels.first { $0.id == id } }

    public func name(of userId: String) -> String {
        members[userId]?.username ?? (userId == me.id ? me.username : "Someone")
    }

    public func image(of userId: String) -> String? {
        members[userId]?.image ?? (userId == me.id ? me.image : nil)
    }

    // MARK: Loading

    /// The community, its channels and members. Called at sign-in and again after every
    /// reconnect, since any of them may have changed while the socket was down.
    public func load() async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        let community: Server
        do {
            guard let first = try await service.servers().first else {
                state = .failed("You aren't in a community yet.")
                return
            }
            community = first
            async let channels = service.channels(serverId: community.id)
            async let members = service.members(serverId: community.id)
            // With the channels, so a thread opened last is there when they are.
            async let activeThreads = service.threads(serverId: community.id)
            let (loadedChannels, loadedMembers) = try await (channels, members)
            let active = try? await activeThreads
            self.community = community
            self.channels = loadedChannels
            self.members = Dictionary(loadedMembers.map { ($0.userId, $0) }, uniquingKeysWith: { _, last in last })
            if let active {
                // Archived ones met since stay; the server's list replaces the active ones.
                threads = threads.filter { $0.value.archived }.merging(active.map { ($0.id, $0) }) { _, fresh in fresh }
                for thread in active {
                    if thread.following == true { following.insert(thread.id) } else { following.remove(thread.id) }
                }
            }
            state = .loaded
        } catch {
            if self.community == nil { state = .failed("Couldn't load the channels.") }
            return
        }
        subscribeToText()
        // The rest only adds to what shows; the channels work without it.
        if let emojis = try? await service.customEmojis(serverId: community.id) { customEmojis = emojis }
        await loadReadState()
        await loadStickers()
        await loadEmojiFavorites()
    }

    // MARK: The gateway

    public func gatewayConnected() {
        isConnected = true
        // Who is in which call, who is online and who is typing are the new socket's to say: it
        // sends the calls that have people and the people who are on, straight away, and nothing
        // of what emptied or went offline while this one was away, so what was known goes.
        voiceStates = [:]
        presence = [:]
        typing = [:]
        // Subscriptions belonged to the old socket.
        subscribed = []
        subscribeToText()
        for id in histories.keys where id != openChannelId {
            histories[id]?.stale = true
        }
        let open = openChannelId
        Task { [weak self] in
            await self?.load()
            if let open { await self?.catchUp(open) }
        }
    }

    public func gatewayDisconnected() {
        isConnected = false
    }

    /// Every text channel, not only the open one, as the desktop does: new messages anywhere
    /// arrive while the app is open.
    func subscribeToText() {
        guard let gateway, gateway.isConnected else { return }
        let ids = channels.filter { $0.type == .text }.map(\.id) + threads.values.filter { !$0.archived }.map(\.id)
        for id in ids where !subscribed.contains(id) {
            if gateway.send(.joinChannel(channelId: id)) { subscribed.insert(id) }
        }
    }

    /// Starts a thread from a channel's message (`name` blank takes the start of the message),
    /// subscribed to at once so its first message arrives here.
    public func startThread(from message: Message, name: String?) async throws -> ChatThread {
        let trimmed = name?.trimmingCharacters(in: .whitespacesAndNewlines)
        let thread = try await service.createThread(channelId: message.channelId, messageId: message.id,
                                                    name: trimmed?.isEmpty == false ? trimmed : nil)
        learn(thread)
        // Starting one follows it (the server's rule too).
        following.insert(thread.id)
        subscribeToText()
        return thread
    }

    /// A thread as the server last described it, and the message it started from with it. An
    /// answer to this person says whether they follow it; a broadcast doesn't.
    func learn(_ thread: ChatThread) {
        threads[thread.id] = thread
        if let follows = thread.following {
            if follows { following.insert(thread.id) } else { following.remove(thread.id) }
        }
        if let starter = thread.starterMessageId {
            updateMessage(starter) { $0.thread = thread }
        }
    }

    // MARK: A channel's history

    /// Subscribed first, then the newest page asked for: nothing sent in between is missed.
    public func open(_ channelId: String) async {
        openChannelId = channelId
        // Where it was read to before this look: the "New" divider's place, once the server has
        // said where that is (a cold start opens on the snapshot first).
        openedReadStates[channelId] = readState(channelId)
        if readStatesLoaded { placedFromServer.insert(channelId) } else { placedFromServer.remove(channelId) }
        if let gateway, gateway.isConnected, !subscribed.contains(channelId), gateway.send(.joinChannel(channelId: channelId)) {
            subscribed.insert(channelId)
        }
        let history = histories[channelId]
        if history == nil || history?.stale == true || history?.firstPage != .loaded {
            await loadNewest(channelId)
        }
        markRead(channelId)
    }

    /// After the socket was down: what came since the newest message here, a page at a time (the
    /// server takes its `createdAt`, and each page's cursor is the next). A channel too far behind
    /// starts again from its newest page.
    func catchUp(_ channelId: String) async {
        guard var after = histories[channelId]?.messages.last?.createdAt else { return await loadNewest(channelId) }
        for _ in 0..<5 {
            guard let page = try? await service.messages(channelId: channelId, after: after) else { return await loadNewest(channelId) }
            page.items.forEach(insert)
            histories[channelId]?.reactions.merge(Reactions.grouped(page.reactions)) { _, fresh in fresh }
            guard page.hasMore, let next = page.cursor ?? page.items.last?.createdAt else {
                if openChannelId == channelId { markRead(channelId) }
                return
            }
            after = next
        }
        await loadNewest(channelId)
    }

    public func readState(_ channelId: String) -> ReadState {
        readStates[channelId] ?? ReadState(channelId: channelId)
    }

    public func isMuted(_ channel: Channel) -> Bool {
        notificationSettings.isMuted(channel: channel.id, category: channel.parentId)
    }

    /// Read to the newest message: here at once, and on the server (so on this person's other
    /// devices) by an ack.
    public func markRead(_ channelId: String) {
        let newest = histories[channelId]?.messages.last
        var state = readState(channelId)
        state.unread = false
        state.mentions = 0
        if let newest {
            state.lastReadAt = newest.createdAt
            state.lastReadMessageId = newest.id
        }
        readStates[channelId] = state
        onRead?(channelId, newest?.createdAt)
        guard readStatesLoaded, let newest, acked[channelId] != newest.id, let gateway, gateway.isConnected else { return }
        if gateway.send(.ack(channelId: channelId, messageId: newest.id)) { acked[channelId] = newest.id }
    }

    /// Saves the notification settings for every device; put back as they were if that fails.
    public func setNotificationSettings(_ settings: NotificationSettings) async {
        let before = notificationSettings
        notificationSettings = settings
        do {
            try await service.saveNotificationSettings(settings)
        } catch {
            notificationSettings = before
            notice = "Couldn't save your notification settings."
        }
    }

    private func loadReadState() async {
        if let states = try? await service.readStates() {
            readStates = Dictionary(states.map { ($0.channelId, $0) }, uniquingKeysWith: { first, _ in first })
            readStatesLoaded = true
            // A channel opened before they came: its divider from them, then read.
            if let open = openChannelId, !placedFromServer.contains(open) {
                openedReadStates[open] = readState(open)
                placedFromServer.insert(open)
                markRead(open)
            }
        }
        if let stored = try? await service.notificationSettings() { notificationSettings = stored.settings }
    }

    public func close(_ channelId: String) {
        if openChannelId == channelId { openChannelId = nil }
    }

    public func loadNewest(_ channelId: String) async {
        if histories[channelId] == nil { histories[channelId] = ChannelHistory() }
        if histories[channelId]?.messages.isEmpty == true { histories[channelId]?.firstPage = .loading }
        do {
            let page = try await service.messages(channelId: channelId, before: nil)
            mergeNewest(page, into: channelId)
        } catch {
            if histories[channelId]?.messages.isEmpty ?? true {
                histories[channelId]?.firstPage = .failed("Couldn't load messages.")
            }
        }
    }

    public func loadOlder(_ channelId: String) async {
        guard let history = histories[channelId], history.hasMore, !history.loadingOlder,
              let cursor = history.messages.first?.createdAt else { return }
        histories[channelId]?.loadingOlder = true
        histories[channelId]?.olderFailed = false
        do {
            let page = try await service.messages(channelId: channelId, before: cursor)
            guard var current = histories[channelId] else { return }
            let known = Set(current.messages.map(\.id))
            current.messages = page.items.filter { !known.contains($0.id) } + current.messages
            for (id, groups) in Reactions.grouped(page.reactions) where current.reactions[id] == nil {
                current.reactions[id] = groups
            }
            current.hasMore = page.hasMore
            current.loadingOlder = false
            histories[channelId] = current
        } catch {
            histories[channelId]?.loadingOlder = false
            histories[channelId]?.olderFailed = true
        }
    }

    /// The newest page into what is loaded. A page covers its span of time completely, so a
    /// loaded message inside that span which the page lacks was deleted meanwhile. When the page
    /// doesn't reach what was loaded (more arrived than a page holds), the gap can't be filled
    /// from here: the history starts over from the page.
    func mergeNewest(_ page: MessagesPage, into channelId: String) {
        var history = histories[channelId] ?? ChannelHistory()
        let pageIds = Set(page.items.map(\.id))
        let pageGroups = Reactions.grouped(page.reactions)
        let oldest = page.items.first.flatMap { Timestamp.parse($0.createdAt) }
        let newest = page.items.last.flatMap { Timestamp.parse($0.createdAt) }
        let overlaps = history.messages.contains { pageIds.contains($0.id) }

        // Messages newer than the page arrived over the gateway while it loaded.
        let arrivedSince = history.messages.filter { message in
            guard !pageIds.contains(message.id) else { return false }
            guard let newest else { return true }
            return (Timestamp.parse(message.createdAt) ?? .distantFuture) > newest
        }

        if history.messages.isEmpty || (!overlaps && page.hasMore) {
            history.messages = page.items + arrivedSince
            history.reactions = pageGroups.merging(
                arrivedSince.compactMap { m in history.reactions[m.id].map { (m.id, $0) } },
                uniquingKeysWith: { page, _ in page }
            )
            history.hasMore = page.hasMore
        } else {
            let before = history.messages.filter { message in
                guard !pageIds.contains(message.id), let oldest, let time = Timestamp.parse(message.createdAt) else { return false }
                return time < oldest
            }
            history.messages = (page.hasMore ? before : []) + page.items + arrivedSince
            for message in page.items {
                history.reactions[message.id] = pageGroups[message.id]
            }
            // Older than what was loaded exists only if it did before, and the page doesn't say
            // the channel begins inside it.
            history.hasMore = page.hasMore && history.hasMore
        }
        history.firstPage = .loaded
        history.stale = false
        histories[channelId] = history
    }

    // MARK: Sending

    /// Sends a message over the gateway. False when the socket is down, so the composer keeps
    /// the text; the message shows when the server sends it back.
    @discardableResult
    public func send(_ text: String, to channelId: String, attachmentIds: [String] = []) -> Bool {
        var content = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !content.isEmpty || !attachmentIds.isEmpty, let gateway, gateway.isConnected else { return false }
        // The server wants some text: a message of files alone carries a single space, as the
        // desktop sends it.
        if content.isEmpty { content = " " }
        notice = nil
        // A send repeated after a reconnect carries the same nonce, and isn't stored twice.
        return gateway.send(.sendMessage(channelId: channelId, content: content, attachmentIds: attachmentIds,
                                         nonce: UUID().uuidString.lowercased()))
    }

    /// A reply: a quote of the original's first line, then the text, as the desktop sends them.
    @discardableResult
    public func reply(_ text: String, to original: Message, ping: Bool, attachmentIds: [String] = []) -> Bool {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty || !attachmentIds.isEmpty else { return false }
        let quoted = Replies.compose(author: name(of: original.senderId), original: original.content,
                                     body: body, ping: ping, memberNames: memberNames)
        return send(quoted, to: original.channelId, attachmentIds: attachmentIds)
    }

    /// Changes one of this person's messages to `text`. A reply keeps its quote line: the text is
    /// the reply's own, which is what the editor shows. False while the socket is down.
    @discardableResult
    public func edit(_ message: Message, to text: String) -> Bool {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard message.senderId == me.id, !body.isEmpty, let gateway, gateway.isConnected else { return false }
        var content = body
        if Replies.parse(message.content, memberNames: memberNames).reply != nil,
           let newline = message.content.firstIndex(of: "\n") {
            content = String(message.content[..<newline]) + "\n" + body
        }
        if content == message.content { return true }
        notice = nil
        return gateway.send(.editMessage(messageId: message.id, content: content))
    }

    /// Deletes one of this person's messages, or as the owner or an admin anyone's; it goes when
    /// the server says it went.
    @discardableResult
    public func delete(_ message: Message) -> Bool {
        guard message.senderId == me.id || isAdmin, let gateway, gateway.isConnected else { return false }
        return gateway.send(.deleteMessage(messageId: message.id))
    }

    /// The community's owner or one of its admins: they pin, delete anyone's message, end anyone's
    /// poll and delete threads.
    public var isAdmin: Bool {
        let role = members[me.id]?.role ?? community?.role
        return role == "owner" || role == "admin"
    }

    /// Says this person is typing: at most every 2.5 s, as the desktop does; the server times it
    /// out on its own.
    public func noteTyping(in channelId: String, now: Date = Date()) {
        if let last = typingSentAt[channelId], now.timeIntervalSince(last) < 2.5 { return }
        guard let gateway, gateway.isConnected, gateway.send(.typingStart(channelId: channelId)) else { return }
        typingSentAt[channelId] = now
    }

    /// The text was sent or cleared.
    public func stopTyping(in channelId: String) {
        guard typingSentAt.removeValue(forKey: channelId) != nil, let gateway, gateway.isConnected else { return }
        gateway.send(.typingStop(channelId: channelId))
    }

    /// online, idle, dnd or invisible, on every device of this person's.
    public func setStatus(_ status: String) {
        guard let gateway, gateway.isConnected, gateway.send(.updateStatus(status: status)) else { return }
        myStatus = status
    }

    /// The names the community's members go by, which make @mentions and reply quotes.
    public var memberNames: Set<String> { Set(members.values.map(\.username)) }

    public var markupContext: Markup.Context {
        Markup.Context(memberNames: memberNames, customEmoji: Set(customEmojis.map(\.name)), nicknames: nicknames)
    }

    /// The nicknames of those who have one, by username: mentions and reply quotes show them.
    public var nicknames: [String: String] {
        Dictionary(members.values.compactMap { member in member.nickname.map { (member.username, $0) } },
                   uniquingKeysWith: { first, _ in first })
    }

    public func reactions(of message: Message) -> [ReactionGroup] {
        histories[message.channelId]?.reactions[message.id] ?? []
    }

    /// Adds this person's reaction, or takes it back. It shows at once; the server's echo of it
    /// changes nothing.
    public func toggleReaction(_ emoji: String, on message: Message) {
        guard let gateway, gateway.isConnected else { return }
        let groups = reactions(of: message)
        let mine = groups.first { $0.emoji == emoji }?.userIds.contains(me.id) ?? false
        let event: ClientEvent = mine
            ? .removeReaction(messageId: message.id, emoji: emoji)
            : .addReaction(messageId: message.id, emoji: emoji)
        guard gateway.send(event) else { return }
        histories[message.channelId]?.reactions[message.id] = mine
            ? Reactions.removing(me.id, emoji, from: groups)
            : Reactions.adding(me.id, emoji, to: groups)
    }

    // MARK: Events

    public func handle(_ event: ServerEvent) {
        switch event {
        case .message(let message):
            insert(message)
            // A message ends its sender's typing there.
            typing[message.channelId]?.removeAll { $0 == message.senderId }
            // Posting in a thread follows it (the server's rule too).
            if message.senderId == me.id, threads[message.channelId] != nil { following.insert(message.channelId) }
            if message.senderId != me.id {
                if message.channelId == openChannelId {
                    markRead(message.channelId)
                } else {
                    var state = readState(message.channelId)
                    state.unread = true
                    if Replies.mentionsMe(message.content, username: me.username, memberNames: memberNames) { state.mentions += 1 }
                    readStates[message.channelId] = state
                }
            }
        case let .readState(channelId, lastReadAt, lastReadMessageId):
            // Read here or on another device; a newer message marks it unread again.
            readStates[channelId] = ReadState(channelId: channelId, lastReadAt: lastReadAt, lastReadMessageId: lastReadMessageId)
            if let lastReadMessageId { acked[channelId] = lastReadMessageId }
            onRead?(channelId, lastReadAt)
        case .notificationSettings(let settings):
            notificationSettings = settings
        case let .messageEdit(messageId, content, editedAt):
            updateMessage(messageId) {
                $0.content = content
                $0.editedAt = editedAt
            }
            updatePins(messageId) {
                $0.content = content
                $0.editedAt = editedAt
            }
        case let .messageDelete(messageId, channelId):
            histories[channelId]?.messages.removeAll { $0.id == messageId }
            histories[channelId]?.reactions[messageId] = nil
            if pins[channelId]?.messages?.contains(where: { $0.id == messageId }) == true {
                pins[channelId]?.messages?.removeAll { $0.id == messageId }
            }
        case let .messageEmbeds(messageId, _, embeds, suppressEmbeds):
            updateMessage(messageId) {
                $0.embeds = embeds
                $0.suppressEmbeds = suppressEmbeds
            }
        case .reactionAdd(let reaction):
            updateReactions(reaction.messageId) { Reactions.adding(reaction.userId, reaction.emoji, to: $0) }
        case .reactionRemove(let reaction):
            updateReactions(reaction.messageId) { Reactions.removing(reaction.userId, reaction.emoji, from: $0) }
        case let .presence(userId, status):
            presence[userId] = status
            // Only this person's own connections hear their real status, invisible included.
            if userId == me.id, status != "offline" { myStatus = status }
        case let .typing(channelId, userId, active):
            guard userId != me.id else { return }
            var typers = typing[channelId] ?? []
            typers.removeAll { $0 == userId }
            if active { typers.append(userId) }
            typing[channelId] = typers
        case let .profileUpdate(userId, username, image):
            if let username { members[userId]?.username = username }
            if let image { members[userId]?.image = image }
        case .memberJoined(let member):
            if member.serverId == community?.id { members[member.userId] = member }
        case let .memberLeft(serverId, userId):
            if serverId == community?.id { members[userId] = nil }
        case let .memberRoleUpdated(_, userId, role):
            members[userId]?.role = role
        case let .channelUpdate(channelId, name):
            if let name, let index = channels.firstIndex(where: { $0.id == channelId }) {
                channels[index].name = name
            }
        case .channelCreated(let channel):
            guard channel.serverId == community?.id, !channels.contains(where: { $0.id == channel.id }) else { return }
            channels.append(channel)
            subscribeToText()
        case let .channelDeleted(channelId, _):
            channels.removeAll { $0.id == channelId }
            histories[channelId] = nil
            voiceStates[channelId] = nil
            subscribed.remove(channelId)
        case let .serverUpdated(serverId, name, threadCleanup):
            if community?.id == serverId {
                community?.name = name
                if let threadCleanup { community?.threadCleanup = threadCleanup }
            }
        case let .memberNicknameUpdated(serverId, userId, nickname):
            if serverId == community?.id { members[userId]?.nickname = nickname }
        case .error(let message):
            notice = message
        case let .messagePin(messageId, channelId, pinnedAt, pinnedBy):
            updateMessage(messageId) {
                $0.pinnedAt = pinnedAt
                $0.pinnedBy = pinnedAt == nil ? nil : pinnedBy
            }
            pinChanged(messageId, in: channelId, pinned: pinnedAt != nil)
        case let .pollUpdate(messageId, _, voterCount, voted):
            updateMessage(messageId) {
                $0.poll?.voterCount = voterCount
                // Their vote taken back: its results go with it, until the end.
                if voted == false, $0.poll?.ended == false { $0.poll?.results = nil }
            }
        case let .pollResults(messageId, _, voterCount, results, ended):
            updateMessage(messageId) {
                $0.poll?.voterCount = voterCount
                $0.poll?.results = results
                $0.poll?.ended = ended
            }
        case .stickersChanged(let serverId):
            if serverId == community?.id { Task { await loadStickers() } }
        case let .voiceState(channelId, participants):
            voiceStates[channelId] = participants.isEmpty ? nil : participants
        case .threadCreated(let thread):
            guard thread.serverId == community?.id else { return }
            learn(thread)
            if thread.creatorId == me.id { following.insert(thread.id) }
            subscribeToText()
        case .threadUpdate(let thread):
            guard thread.serverId == community?.id else { return }
            let before = threads[thread.id]
            learn(thread)
            // Archived by the cleanup: following it ended (the server's rule too), and it leaves
            // no unread mark behind.
            if thread.archived, before?.archived != true {
                following.remove(thread.id)
                readStates[thread.id] = ReadState(channelId: thread.id)
            }
            if let index = archived?.items.firstIndex(where: { $0.id == thread.id }) {
                if thread.archived { archived?.items[index] = thread } else { archived?.items.remove(at: index) }
            }
            subscribeToText()
        case let .threadDeleted(threadId, _, starterMessageId):
            threads[threadId] = nil
            histories[threadId] = nil
            following.remove(threadId)
            readStates[threadId] = nil
            archived?.items.removeAll { $0.id == threadId }
            subscribed.remove(threadId)
            if let starterMessageId { updateMessage(starterMessageId) { $0.thread = nil } }
        case .voice(let event):
            // The call itself is the app's (CallController); the list only needs the lock.
            if case let .lockToggled(channelId, isLocked) = event, let index = channels.firstIndex(where: { $0.id == channelId }) {
                channels[index].isLocked = isLocked
            }
        case .dm: break
        case .room, .other:
            // A room's music and soundboard are the call's (Call/RoomMedia.swift).
            break
        }
    }

    /// A message from the gateway, into the channel's history if it is loaded. Until a channel
    /// is opened its history loads from the server, newest first, so nothing is lost by skipping.
    func insert(_ message: Message) {
        guard var history = histories[message.channelId] else { return }
        if let index = history.messages.firstIndex(where: { $0.id == message.id }) {
            history.messages[index] = message
        } else if let last = history.messages.last, Self.isBefore(message, last) {
            let index = history.messages.firstIndex { Self.isBefore(message, $0) } ?? history.messages.endIndex
            history.messages.insert(message, at: index)
        } else {
            history.messages.append(message)
        }
        histories[message.channelId] = history
    }

    private func channelOf(message id: String) -> String? {
        histories.first { $0.value.messages.contains { $0.id == id } }?.key
    }

    /// Loads the community's stickers again: at sign-in, when the server says the set changed, and
    /// as the picker's Stickers tab opens, as the desktop's does. A set already here stays when a
    /// reload fails; only a first load that fails is said, and a retry shows it loading again.
    public func loadStickers() async {
        guard let community else { return }
        // One at a time: a call while one is on its way loads again after it, for what changed meanwhile.
        guard !loadingStickers else {
            stickersAgain = true
            return
        }
        loadingStickers = true
        defer { loadingStickers = false }
        repeat {
            stickersAgain = false
            if case .failed = stickersState { stickersState = .loading }
            do {
                let list = try await service.stickers(serverId: community.id)
                stickers = Dictionary(list.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
                stickerList = list
                stickersState = .loaded
            } catch {
                if stickersState != .loaded { stickersState = .failed("Couldn't load stickers.") }
            }
        } while stickersAgain
    }

    /// Votes in a poll: the answer's index (a poll that takes several gets one at a time here).
    @discardableResult
    public func vote(_ answer: Int, in message: Message) -> Bool {
        vote([answer], in: message)
    }

    /// Votes for the answers picked (one, or several in a poll that takes several), as the
    /// desktop's Vote sends them; an empty list takes this person's vote back.
    @discardableResult
    public func vote(_ answers: [Int], in message: Message) -> Bool {
        guard let poll = message.poll, !poll.ended, answers.allSatisfy(poll.answers.indices.contains),
              poll.multi || answers.count <= 1, let gateway else { return false }
        return gateway.send(.pollVote(messageId: message.id, answers: answers))
    }

    func updateMessage(_ id: String, _ change: (inout Message) -> Void) {
        guard let channelId = channelOf(message: id),
              let index = histories[channelId]?.messages.firstIndex(where: { $0.id == id }) else { return }
        change(&histories[channelId]!.messages[index])
    }

    private func updateReactions(_ messageId: String, _ change: ([ReactionGroup]) -> [ReactionGroup]) {
        guard let channelId = channelOf(message: messageId) else { return }
        // Worked out first: an optional-chained assignment starts writing before its right side
        // runs, and reading `histories` there would overlap that write.
        let groups = change(histories[channelId]?.reactions[messageId] ?? [])
        histories[channelId]?.reactions[messageId] = groups
    }

    static func isBefore(_ a: Message, _ b: Message) -> Bool {
        let ta = Timestamp.parse(a.createdAt) ?? .distantPast
        let tb = Timestamp.parse(b.createdAt) ?? .distantPast
        return ta == tb ? a.id < b.id : ta < tb
    }
}

/// What the phone keeps between launches, so it opens on what was there, even offline: the
/// community, its channels, members and emoji, read state, and the newest messages of each
/// channel that was open. The server's answers replace it as they come.
public struct ChatSnapshot: Codable, Sendable, Equatable {
    public var community: Server
    public var channels: [Channel]
    public var members: [Member]
    public var customEmojis: [CustomEmoji]
    public var readStates: [ReadState]
    /// Each channel's newest messages, oldest first.
    public var messages: [String: [Message]]
    /// Their reactions, by message (absent in a snapshot from before they were kept).
    public var reactions: [String: [Reaction]]?
    /// The threads this phone knew, and which of them this person follows.
    public var threads: [ChatThread]?
    public var following: [String]?
    /// The channels whose kept messages are all they have: their start shows at once.
    public var complete: [String]?

    /// Two pages, per channel: a screen and a scroll back.
    public static let messagesKept = 100

    public init(community: Server, channels: [Channel], members: [Member], customEmojis: [CustomEmoji], readStates: [ReadState],
                messages: [String: [Message]], reactions: [String: [Reaction]]? = nil, threads: [ChatThread]? = nil,
                following: [String]? = nil, complete: [String]? = nil) {
        self.community = community
        self.channels = channels
        self.members = members
        self.customEmojis = customEmojis
        self.readStates = readStates
        self.messages = messages
        self.reactions = reactions
        self.threads = threads
        self.following = following
        self.complete = complete
    }
}

extension ChatStore {
    public func snapshot() -> ChatSnapshot? {
        guard let community, state == .loaded else { return nil }
        var kept: [String: [Message]] = [:]
        var reactions: [String: [Reaction]] = [:]
        var complete: [String] = []
        for (channelId, history) in histories where !history.messages.isEmpty {
            let messages = Array(history.messages.suffix(ChatSnapshot.messagesKept))
            kept[channelId] = messages
            let flat = messages.flatMap { message in
                (history.reactions[message.id] ?? []).flatMap { group in
                    group.userIds.map { Reaction(messageId: message.id, userId: $0, emoji: group.emoji) }
                }
            }
            if !flat.isEmpty { reactions[channelId] = flat }
            if !history.hasMore, messages.count == history.messages.count { complete.append(channelId) }
        }
        return ChatSnapshot(
            community: community,
            channels: channels,
            members: Array(members.values),
            customEmojis: customEmojis,
            readStates: Array(readStates.values),
            messages: kept,
            reactions: reactions,
            threads: Array(threads.values),
            following: Array(following),
            complete: complete
        )
    }

    /// Shows a snapshot until the server answers: only in a store with nothing loaded yet. Its
    /// channels count as stale, so opening one loads it again.
    public func restore(_ snapshot: ChatSnapshot) {
        guard community == nil else { return }
        community = snapshot.community
        channels = snapshot.channels
        members = Dictionary(snapshot.members.map { ($0.userId, $0) }, uniquingKeysWith: { _, last in last })
        customEmojis = snapshot.customEmojis
        readStates = Dictionary(snapshot.readStates.map { ($0.channelId, $0) }, uniquingKeysWith: { first, _ in first })
        let complete = Set(snapshot.complete ?? [])
        for (channelId, messages) in snapshot.messages {
            var history = ChannelHistory()
            history.messages = messages
            history.reactions = Reactions.grouped(snapshot.reactions?[channelId] ?? [])
            history.hasMore = !complete.contains(channelId)
            history.firstPage = .loaded
            history.stale = true
            histories[channelId] = history
        }
        for thread in snapshot.threads ?? [] { threads[thread.id] = thread }
        following = Set(snapshot.following ?? [])
        state = .loaded
    }
}
