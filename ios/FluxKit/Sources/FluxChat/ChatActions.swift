import Foundation
import FluxProtocol

/// A channel's pinned messages as last asked for (nil until they come), and whether asking failed.
public struct PinList: Equatable, Sendable {
    public internal(set) var messages: [Message]?
    public internal(set) var failed = false
    public internal(set) var loading = false

    public init(messages: [Message]? = nil) {
        self.messages = messages
    }
}

/// One channel's archived threads, a page at a time, maybe searched by name (the threads list).
public struct ArchivedThreads: Equatable, Sendable {
    public let channelId: String
    /// What their names were searched for ("" for all of them).
    public let search: String
    public internal(set) var items: [ChatThread]
    public internal(set) var cursor: String?
    public internal(set) var hasMore: Bool
    public internal(set) var loading: Bool
    public internal(set) var failed = false
}

/// A message to bring into view: its channel (or thread), its id, and when it was sent, which
/// says how far back its history has to load.
public struct JumpTarget: Equatable, Sendable {
    public let channelId: String
    public let messageId: String
    public let createdAt: String

    public init(channelId: String, messageId: String, createdAt: String) {
        self.channelId = channelId
        self.messageId = messageId
        self.createdAt = createdAt
    }

    public init(_ message: Message) {
        self.init(channelId: message.channelId, messageId: message.id, createdAt: message.createdAt)
    }
}

extension ChatStore {
    // MARK: Pins

    /// Asks for a channel's pins; a list already shown stays until the answer comes.
    public func loadPins(_ channelId: String) async {
        var list = pins[channelId] ?? PinList()
        list.failed = false
        list.loading = true
        pins[channelId] = list
        do {
            let loaded = try await service.pins(channelId: channelId)
            pins[channelId] = PinList(messages: loaded)
        } catch {
            pins[channelId]?.loading = false
            if pins[channelId]?.messages == nil { pins[channelId]?.failed = true }
        }
    }

    /// Pins or unpins a message (admins only; the server checks, and its refusal shows as the
    /// notice). False while the socket is down.
    @discardableResult
    public func setPinned(_ message: Message, _ pinned: Bool) -> Bool {
        guard let gateway, gateway.isConnected else { return false }
        notice = nil
        return gateway.send(pinned ? .pinMessage(messageId: message.id) : .unpinMessage(messageId: message.id))
    }

    /// A pin or unpin heard: a list that holds the channel's pins follows. A new pin comes with
    /// its message, files and all, so the list asks again.
    func pinChanged(_ messageId: String, in channelId: String, pinned: Bool) {
        guard pins[channelId] != nil else { return }
        if pinned {
            Task { await loadPins(channelId) }
        } else {
            pins[channelId]?.messages?.removeAll { $0.id == messageId }
        }
    }

    func updatePins(_ messageId: String, _ change: (inout Message) -> Void) {
        for (channelId, list) in pins {
            guard let index = list.messages?.firstIndex(where: { $0.id == messageId }) else { continue }
            change(&pins[channelId]!.messages![index])
        }
    }

    // MARK: Jumping

    /// Brings a message into reach: its channel's history loads back to it (in as few requests as
    /// the server allows), then `jumpTarget` names it for the list to show and mark. False, with
    /// the notice saying so, when it is gone.
    @discardableResult
    public func jump(to target: JumpTarget) async -> Bool {
        jumps += 1
        let jump = jumps
        if histories[target.channelId]?.firstPage != .loaded || histories[target.channelId]?.messages.isEmpty != false {
            await loadNewest(target.channelId)
        }
        for _ in 0..<8 {
            guard jump == jumps, let history = histories[target.channelId] else { return false }
            if history.messages.contains(where: { $0.id == target.messageId }) {
                jumpTarget = target
                return true
            }
            // Not where it would be among what is loaded, and nothing older left to look through.
            guard history.hasMore, let oldest = history.messages.first,
                  (Timestamp.parse(target.createdAt) ?? .distantFuture) < (Timestamp.parse(oldest.createdAt) ?? .distantPast)
            else {
                notice = "That message was deleted."
                return false
            }
            do {
                let page = try await service.messages(channelId: target.channelId, before: oldest.createdAt, backTo: target.createdAt)
                guard var current = histories[target.channelId] else { return false }
                let known = Set(current.messages.map(\.id))
                current.messages = page.items.filter { !known.contains($0.id) } + current.messages
                for (id, groups) in Reactions.grouped(page.reactions) where current.reactions[id] == nil {
                    current.reactions[id] = groups
                }
                // A page that brings nothing has nothing older behind it either.
                current.hasMore = page.hasMore && !page.items.isEmpty
                histories[target.channelId] = current
            } catch {
                notice = "Couldn't load that message."
                return false
            }
        }
        return false
    }

    /// The list has shown the message it was asked to.
    public func jumped() {
        jumpTarget = nil
    }

    // MARK: Following threads

    public func isFollowing(_ threadId: String) -> Bool { following.contains(threadId) }

    /// Follows a thread or stops: at once here, put back if the server says no.
    public func setFollowing(_ threadId: String, _ follow: Bool) async {
        let before = following
        if follow { following.insert(threadId) } else { following.remove(threadId) }
        do {
            try await service.followThread(threadId, follow: follow)
        } catch {
            following = before
            notice = "Couldn't change following that thread."
        }
    }

    /// Its creator and admins rename it; the server's answer is the thread as it now is.
    public func renameThread(_ threadId: String, to name: String) async throws {
        let renamed = try await service.renameThread(threadId, to: name.trimmingCharacters(in: .whitespacesAndNewlines))
        learn(renamed)
    }

    /// Admins delete a thread, with its messages.
    public func deleteThread(_ threadId: String) async throws {
        let thread = threads[threadId]
        try await service.deleteThread(threadId)
        handle(.threadDeleted(threadId: threadId, parentChannelId: thread?.parentChannelId ?? "", starterMessageId: thread?.starterMessageId))
    }

    /// A thread as the server answered this person (with whether they follow it).
    public func remember(_ thread: ChatThread) {
        guard thread.serverId == community?.id || community == nil else { return }
        learn(thread)
    }

    /// May rename it: its creator, or an admin.
    public func mayRename(_ thread: ChatThread) -> Bool { thread.creatorId == me.id || isAdmin }

    /// A channel's archived threads: the first page, those whose names hold `search`, or with
    /// `more` the next page of the list there is.
    public func loadArchived(_ channelId: String, search: String = "", more: Bool = false) async {
        guard let community else { return }
        if more {
            guard let list = archived, list.channelId == channelId, list.hasMore, !list.loading else { return }
        }
        let query = more ? (archived?.search ?? "") : search.trimmingCharacters(in: .whitespacesAndNewlines)
        let kept = more ? (archived?.items ?? []) : []
        let cursor = more ? archived?.cursor : nil
        archived = ArchivedThreads(channelId: channelId, search: query, items: kept, cursor: cursor, hasMore: false, loading: true)
        do {
            let page = try await service.archivedThreads(serverId: community.id, channelId: channelId, before: cursor,
                                                         search: query.isEmpty ? nil : query)
            // A list since replaced (another channel, another search) drops this answer.
            guard archived?.channelId == channelId, archived?.search == query else { return }
            for thread in page.items { learn(thread) }
            archived = ArchivedThreads(channelId: channelId, search: query, items: kept + page.items, cursor: page.cursor,
                                       hasMore: page.hasMore, loading: false)
        } catch {
            guard archived?.channelId == channelId, archived?.search == query else { return }
            archived?.loading = false
            archived?.failed = true
        }
    }

    // MARK: Forwarding, polls, embeds

    /// Forwards a message into a text channel of the community: the server makes the forward (a
    /// new message of this person's holding the original as it was), and the note goes after it
    /// as a message of its own. False while the socket is down.
    @discardableResult
    public func forward(_ message: Message, to channelId: String, note: String = "") -> Bool {
        guard let gateway, gateway.isConnected, gateway.send(.forwardMessage(messageId: message.id, channelId: channelId)) else {
            return false
        }
        notice = nil
        let text = note.trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.isEmpty { send(text, to: channelId) }
        return true
    }

    /// Posts a poll in a channel; its question is the message's text. False while the socket is down.
    @discardableResult
    public func post(_ poll: NewPoll, in channelId: String) -> Bool {
        guard let gateway, gateway.isConnected else { return false }
        notice = nil
        return gateway.send(.postPoll(channelId: channelId, poll: poll, nonce: UUID().uuidString.lowercased()))
    }

    /// Ends a poll before its time: its author or an admin.
    @discardableResult
    public func endPoll(_ message: Message) -> Bool {
        guard message.poll != nil, message.senderId == me.id || isAdmin, let gateway, gateway.isConnected else { return false }
        return gateway.send(.pollEnd(messageId: message.id))
    }

    /// Asks for a poll as this person may see it now: its time is up and the results haven't come.
    public func refreshPoll(_ message: Message) async {
        guard let poll = try? await service.poll(messageId: message.id) else { return }
        updateMessage(message.id) { $0.poll = poll }
    }

    /// The author takes the link previews off one of their messages, for everyone.
    @discardableResult
    public func removeEmbeds(_ message: Message) -> Bool {
        guard message.senderId == me.id, let gateway, gateway.isConnected else { return false }
        return gateway.send(.suppressEmbeds(messageId: message.id))
    }

    /// A sticker, sent at once on its own (`<sticker:ID>`): the draft and its files stay.
    @discardableResult
    public func sendSticker(_ id: String, to channelId: String) -> Bool {
        send("<sticker:\(id)>", to: channelId)
    }

    // MARK: Reading

    /// Where the "New" divider goes in a channel: the first message from someone else after the
    /// read point it had when it was opened.
    public func unreadMarker(in channelId: String, openedAt: Date? = nil) -> String? {
        guard let state = openedReadStates[channelId], let history = histories[channelId] else { return nil }
        return Unread.firstUnread(in: history.messages, after: state, me: me.id, hasOlder: history.hasMore, openedAt: openedAt)
    }

    /// What a member is called here (their nickname, else their username) by username, as a reply
    /// quote or a mention names them.
    public func displayName(username: String) -> String {
        members.values.first { $0.username == username }?.displayName ?? username
    }
}
