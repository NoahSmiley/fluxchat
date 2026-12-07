import Foundation

/// What a push from the server carries (crates/server/src/push): ids and the badge, never what
/// anyone wrote. A message or DM names where it was and which one; a read names where the person
/// read to, on any device; a badge update carries only the count.
public struct PushPayload: Equatable, Sendable {
    public enum Kind: String, Sendable {
        case message, dm, read, badge
    }

    public let kind: Kind
    public let channelId: String?
    public let messageId: String?
    /// A read's point: the time of the newest message it covers.
    public let lastReadAt: String?
    /// The count the app badge shows once this arrives.
    public let badge: Int?

    public init(kind: Kind, channelId: String? = nil, messageId: String? = nil, lastReadAt: String? = nil, badge: Int? = nil) {
        self.kind = kind
        self.channelId = channelId
        self.messageId = messageId
        self.lastReadAt = lastReadAt
        self.badge = badge
    }

    private struct Wire: Decodable {
        struct Aps: Decodable { let badge: Int? }
        struct Flux: Decodable {
            let kind: String
            let channelId: String?
            let messageId: String?
            let lastReadAt: String?
        }
        let aps: Aps?
        let flux: Flux
    }

    /// From the push's JSON; nil for one that isn't the server's, or of a kind this app doesn't know.
    public init?(json: Data) {
        guard let wire = try? JSONDecoder().decode(Wire.self, from: json), let kind = Kind(rawValue: wire.flux.kind) else {
            return nil
        }
        self.init(kind: kind, channelId: wire.flux.channelId, messageId: wire.flux.messageId,
                  lastReadAt: wire.flux.lastReadAt, badge: wire.aps?.badge)
    }

    /// From a delivered notification's `userInfo`, which is the push's JSON as objects.
    public init?(userInfo: [AnyHashable: Any]) {
        let object = Dictionary(uniqueKeysWithValues: userInfo.compactMap { key, value in (key as? String).map { ($0, value) } })
        guard JSONSerialization.isValidJSONObject(object), let json = try? JSONSerialization.data(withJSONObject: object) else {
            return nil
        }
        self.init(json: json)
    }
}

/// One message as `GET /api/messages/{id}` gives it: with its channel's name and its sender, so a
/// notification can say who wrote what, and where.
public struct MessageView: Decodable, Sendable, Equatable {
    public struct Place: Decodable, Sendable, Equatable {
        public let id: String
        public let name: String
    }

    public struct Sender: Decodable, Sendable, Equatable {
        public let id: String
        public let username: String
        /// An absolute URL, or nil for no picture.
        public let image: String?
    }

    public let message: Message
    public let channel: Place
    public let sender: Sender
}

/// A direct conversation, as `GET /api/dms` lists it.
public struct DirectConversation: Decodable, Sendable, Equatable, Identifiable {
    public struct Person: Decodable, Sendable, Equatable {
        public let id: String
        public let username: String
        public let image: String?
    }

    public let id: String
    public let otherUser: Person
}

/// A DM as the server keeps it: sealed on the sender's device, opened only on the two people's.
public struct DirectMessage: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public let dmChannelId: String
    public let senderId: String
    public let ciphertext: String
    public let mlsEpoch: Int
    public let createdAt: String
}

/// A page of a DM conversation, oldest first.
public struct DirectMessagesPage: Decodable, Sendable, Equatable {
    public let items: [DirectMessage]
    public let hasMore: Bool
}

extension APIClient {
    /// One message, with its channel's name and its sender (members of its channel only).
    public func message(id: String) async throws -> MessageView {
        try await request("GET", "/api/messages/\(id.pathSafe)")
    }

    /// Sends without the gateway, as a reply from a notification does: the nonce makes a repeat
    /// store nothing. Answers the message as the server stored it.
    @discardableResult
    public func send(_ content: String, to channelId: String, nonce: String) async throws -> Message {
        struct Body: Encodable, Sendable {
            let content: String
            let nonce: String
        }
        return try await request("POST", "/api/channels/\(channelId.pathSafe)/messages", body: Body(content: content, nonce: nonce))
    }

    /// Read to the message, without the gateway: the server tells this person's other devices.
    public func ack(channelId: String, messageId: String) async throws {
        struct Body: Encodable, Sendable { let messageId: String }
        let _: NoContent = try await request("POST", "/api/channels/\(channelId.pathSafe)/ack", body: Body(messageId: messageId))
    }

    /// The count the app badge shows; the server then takes this session's phone to show it.
    public func badge() async throws -> Int {
        struct Answer: Decodable { let badge: Int }
        let answer: Answer = try await request("GET", "/api/me/badge")
        return answer.badge
    }

    /// Pushes go to this phone (its APNs device token, in hex) for as long as this session lasts.
    /// `environment` is the APNs environment the app was built for: `sandbox` or `production`.
    public func registerForPush(deviceToken: String, environment: String) async throws {
        struct Body: Encodable, Sendable { let environment: String }
        let _: NoContent = try await request("PUT", "/api/push/devices/\(deviceToken.pathSafe)", body: Body(environment: environment))
    }

    public func unregisterForPush(deviceToken: String) async throws {
        let _: NoContent = try await request("DELETE", "/api/push/devices/\(deviceToken.pathSafe)")
    }

    public func directConversations() async throws -> [DirectConversation] {
        try await request("GET", "/api/dms")
    }

    /// The newest page of a DM conversation.
    public func directMessages(in conversationId: String) async throws -> DirectMessagesPage {
        try await request("GET", "/api/dms/\(conversationId.pathSafe)/messages")
    }
}

extension Data {
    /// An APNs device token as the server takes it: lowercase hex.
    public var hexToken: String {
        map { String(format: "%02x", $0) }.joined()
    }
}
