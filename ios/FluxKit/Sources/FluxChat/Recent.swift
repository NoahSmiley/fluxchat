import Foundation
import FluxProtocol

/// What Home's list says of a channel's newest message, in one line: "maya: the text" for words,
/// and what was posted for the rest ("maya posted a photo", "maya posted a clip").
public enum RecentLine {
    public static func text(of message: Message, author: String, memberNames: Set<String> = []) -> String {
        let own = Replies.parse(message.content, memberNames: memberNames).body
        if Stickers.id(of: own) != nil { return "\(author) sent a sticker" }
        let words = Markdown.plainText(own)
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        if message.poll != nil { return words.isEmpty ? "\(author) started a poll" : "\(author) started a poll: \(words)" }
        if !words.isEmpty { return "\(author): \(words)" }
        let files = message.attachments.isEmpty ? (message.forward?.attachments.map(\.attachment) ?? []) : message.attachments
        if !files.isEmpty { return "\(author) posted \(posted(files))" }
        if message.forward != nil { return "\(author) forwarded a message" }
        if !(message.embeds ?? []).isEmpty { return "\(author) posted a link" }
        return "\(author) posted a message"
    }

    /// When a channel's last message came, as a list of conversations says it: "9:41 AM" today,
    /// "Yesterday", the weekday within the week ("Mon"), else the date ("Nov 3", with the year
    /// when it isn't this one).
    public static func when(_ date: Date, now: Date = Date(), calendar: Calendar = .current, locale: Locale = .current) -> String {
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)).day ?? 0
        if days <= 0 { return Timeline.clock(date, calendar: calendar, locale: locale) }
        if days == 1 { return "Yesterday" }
        let style = Date.FormatStyle(locale: locale, calendar: calendar, timeZone: calendar.timeZone)
        if days < 7 { return date.formatted(style.weekday(.abbreviated)) }
        if calendar.component(.year, from: date) == calendar.component(.year, from: now) {
            return date.formatted(style.month(.abbreviated).day())
        }
        return date.formatted(style.month(.abbreviated).day().year())
    }

    /// "a photo", "3 photos", "a clip", "2 clips", "a file" (any mix is files).
    static func posted(_ files: [Attachment]) -> String {
        let kind: (one: String, many: String)
        if files.allSatisfy({ $0.contentType.hasPrefix("image/") }) {
            kind = ("a photo", "photos")
        } else if files.allSatisfy({ $0.contentType.hasPrefix("video/") }) {
            kind = ("a clip", "clips")
        } else {
            kind = ("a file", "files")
        }
        return files.count == 1 ? kind.one : "\(files.count) \(kind.many)"
    }
}

extension ChatStore {
    /// What this server calls someone: their nickname here, else their username.
    public func displayName(of userId: String) -> String {
        members[userId]?.displayName ?? name(of: userId)
    }

    /// Each text channel's newest page, for Home's list of what was last said where: the ones not
    /// loaded yet, or not current since the socket dropped, a few at a time. Opening one of them
    /// afterwards has its history at once.
    public func loadRecent() async {
        // Recent's threads too (those written in during the last day): they open at once as well.
        let day = Date().addingTimeInterval(-24 * 60 * 60)
        let recentThreads = threads.values.filter { !$0.archived && (Timestamp.parse($0.lastMessageAt) ?? .distantPast) > day }.map(\.id)
        let ids = (channels.filter { $0.type == .text }.map(\.id) + recentThreads).filter { id in
            guard let history = histories[id] else { return true }
            return history.stale || history.firstPage != .loaded
        }
        await withTaskGroup(of: Void.self) { group in
            var waiting = ids.makeIterator()
            for _ in 0..<4 {
                guard let id = waiting.next() else { break }
                group.addTask { await self.loadNewest(id) }
            }
            while await group.next() != nil {
                if let id = waiting.next() { group.addTask { await self.loadNewest(id) } }
            }
        }
    }

    /// The newest message this phone has of a channel or thread.
    public func latestMessage(in channelId: String) -> Message? {
        histories[channelId]?.messages.last
    }

    /// How many messages from others came after the read point, when what is loaded reaches back
    /// to it; nil when it doesn't, or nothing is new (the list then shows a dot, or nothing).
    public func unreadCount(in channelId: String) -> Int? {
        let state = readState(channelId)
        guard state.unread, let messages = histories[channelId]?.messages, !messages.isEmpty else { return nil }
        let others: [Message]
        if let id = state.lastReadMessageId, let index = messages.firstIndex(where: { $0.id == id }) {
            others = messages[(index + 1)...].filter { $0.senderId != me.id }
        } else if let readAt = state.lastReadAt.flatMap(Timestamp.parse),
                  let first = messages.first.flatMap({ Timestamp.parse($0.createdAt) }),
                  first <= readAt {
            others = messages.filter { $0.senderId != me.id && (Timestamp.parse($0.createdAt) ?? .distantPast) > readAt }
        } else if state.lastReadAt == nil, histories[channelId]?.hasMore == false {
            // Never read, and all of it is here.
            others = messages.filter { $0.senderId != me.id }
        } else {
            return nil
        }
        return others.isEmpty ? nil : others.count
    }
}

/// A row of Home's Recent: a channel, or a thread written in during the last day.
public struct RecentEntry: Identifiable, Sendable, Equatable {
    public let id: String
    public let name: String
    /// A thread's channel, by name; nil for a channel.
    public let parentName: String?
    /// The newest message this phone has of it.
    public let latest: Message?
    /// When it was last written in.
    public let time: Date?
    public let mentions: Int
    /// How many are new, when it can be told.
    public let unreadCount: Int?
    public let unread: Bool
    public let muted: Bool
}

extension ChatStore {
    /// What Home calls recent: the channels with something unread (those that mention you first),
    /// then the channels written in during the last seven days, newest first, and the threads
    /// written in during the last day among them. Muted channels count as read.
    public func recent(now: Date = Date()) -> [RecentEntry] {
        let week = now.addingTimeInterval(-7 * 24 * 60 * 60)
        let day = now.addingTimeInterval(-24 * 60 * 60)
        var entries: [RecentEntry] = []
        for channel in channels where channel.type == .text {
            let state = readState(channel.id)
            let muted = isMuted(channel)
            let latest = latestMessage(in: channel.id)
            let time = latest.flatMap { Timestamp.parse($0.createdAt) }
            let unread = !muted && (state.unread || state.mentions > 0)
            guard unread || (time.map { $0 > week } ?? false) else { continue }
            entries.append(RecentEntry(id: channel.id, name: channel.name, parentName: nil, latest: latest, time: time,
                                       mentions: muted ? 0 : state.mentions, unreadCount: muted ? nil : unreadCount(in: channel.id),
                                       unread: unread, muted: muted))
        }
        for thread in threads.values {
            guard let last = Timestamp.parse(thread.lastMessageAt), last > day,
                  let parent = channel(thread.parentChannelId) else { continue }
            let state = readState(thread.id)
            let muted = isMuted(parent)
            let latest = latestMessage(in: thread.id)
            entries.append(RecentEntry(id: thread.id, name: thread.name, parentName: parent.name, latest: latest,
                                       time: latest.flatMap { Timestamp.parse($0.createdAt) } ?? last,
                                       mentions: muted ? 0 : state.mentions, unreadCount: muted ? nil : unreadCount(in: thread.id),
                                       unread: !muted && (state.unread || state.mentions > 0), muted: muted))
        }
        return entries.sorted { a, b in
            if (a.mentions > 0) != (b.mentions > 0) { return a.mentions > 0 }
            if a.unread != b.unread { return a.unread }
            switch (a.time, b.time) {
            case let (x?, y?) where x != y: return x > y
            case (_?, nil): return true
            case (nil, _?): return false
            default: return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
            }
        }
    }
}
