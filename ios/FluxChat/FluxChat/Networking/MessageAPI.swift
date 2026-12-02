import Foundation

struct LinkPreview: Decodable {
    let url: String
    let title: String?
    let description: String?
    let image: String?
    let domain: String?
}

enum MessageAPI {
    /// The page of messages before `cursor`, or the newest page when `cursor` is nil.
    static func getMessages(channelId: String, cursor: String? = nil) async throws -> Page<Message> {
        var path = "/channels/\(channelId)/messages"
        if let cursor {
            path += "?cursor=\(cursor.percentEncodedComponent)"
        }
        return try await APIClient.shared.request("GET", path)
    }

    /// Full-text search within a channel; the server returns at most 50 matches, best first.
    static func searchMessages(channelId: String, query: String) async throws -> [Message] {
        struct Results: Decodable {
            let items: [Message]
        }
        let path = "/channels/\(channelId)/messages/search?q=\(query.percentEncodedComponent)"
        let results: Results = try await APIClient.shared.request("GET", path)
        return results.items
    }

    static func getReactions(messageIds: [String]) async throws -> [Reaction] {
        try await APIClient.shared.request("GET", "/messages/reactions?ids=\(messageIds.joined(separator: ","))")
    }

    static func getLinkPreview(url: String) async throws -> LinkPreview {
        try await APIClient.shared.request("GET", "/link-preview?url=\(url.percentEncodedComponent)")
    }
}
