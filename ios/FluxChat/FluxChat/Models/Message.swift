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

/// One page of a message history, oldest message first. `cursor` fetches the page before it.
struct Page<Item: Decodable>: Decodable {
    let items: [Item]
    let cursor: String?
    let hasMore: Bool
}
