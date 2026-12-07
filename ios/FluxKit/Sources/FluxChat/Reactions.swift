import FluxProtocol

/// Everyone who reacted to a message with one emoji, in the order they did.
public struct ReactionGroup: Identifiable, Equatable, Sendable {
    public let emoji: String
    public var userIds: [String]

    public var id: String { emoji }
    public var count: Int { userIds.count }

    public init(emoji: String, userIds: [String]) {
        self.emoji = emoji
        self.userIds = userIds
    }
}

public enum Reactions {
    /// The groups of each message, by message id, each in the order its first reaction came.
    public static func grouped(_ reactions: [Reaction]) -> [String: [ReactionGroup]] {
        var groups: [String: [ReactionGroup]] = [:]
        for reaction in reactions {
            groups[reaction.messageId] = adding(reaction.userId, reaction.emoji, to: groups[reaction.messageId] ?? [])
        }
        return groups
    }

    /// The same reaction twice is one reaction: the server echoes what this app already shows.
    public static func adding(_ userId: String, _ emoji: String, to groups: [ReactionGroup]) -> [ReactionGroup] {
        var groups = groups
        if let index = groups.firstIndex(where: { $0.emoji == emoji }) {
            if !groups[index].userIds.contains(userId) { groups[index].userIds.append(userId) }
        } else {
            groups.append(ReactionGroup(emoji: emoji, userIds: [userId]))
        }
        return groups
    }

    public static func removing(_ userId: String, _ emoji: String, from groups: [ReactionGroup]) -> [ReactionGroup] {
        var groups = groups
        guard let index = groups.firstIndex(where: { $0.emoji == emoji }) else { return groups }
        groups[index].userIds.removeAll { $0 == userId }
        if groups[index].userIds.isEmpty { groups.remove(at: index) }
        return groups
    }
}
