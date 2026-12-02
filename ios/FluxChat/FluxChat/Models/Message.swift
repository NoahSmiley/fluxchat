import Foundation

struct Message: Decodable, Identifiable {
    let id: String
    let channelId: String
    let senderId: String
    var content: String
    let createdAt: String
    var editedAt: String?
    var attachments: [Attachment]?
}

struct Reaction: Decodable {
    let messageId: String
    let userId: String
    let emoji: String
}

/// Everyone who reacted to a message with one emoji, in the order they reacted.
struct ReactionGroup: Identifiable {
    let emoji: String
    var userIds: [String]

    var id: String { emoji }

    static func byMessage(_ reactions: [Reaction]) -> [String: [ReactionGroup]] {
        var groups: [String: [ReactionGroup]] = [:]
        for reaction in reactions {
            if let index = groups[reaction.messageId]?.firstIndex(where: { $0.emoji == reaction.emoji }) {
                groups[reaction.messageId]?[index].userIds.append(reaction.userId)
            } else {
                groups[reaction.messageId, default: []].append(
                    ReactionGroup(emoji: reaction.emoji, userIds: [reaction.userId])
                )
            }
        }
        return groups
    }
}

/// One page of a message history, oldest message first. `cursor` fetches the page before it.
struct Page<Item: Decodable>: Decodable {
    let items: [Item]
    let cursor: String?
    let hasMore: Bool
}
