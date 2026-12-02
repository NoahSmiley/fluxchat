import Foundation

enum DMAPI {
    static func getDMChannels() async throws -> [DMChannel] {
        try await APIClient.shared.request("GET", "/dms")
    }

    /// The newest page of a conversation.
    static func getDMMessages(dmChannelId: String) async throws -> Page<DMMessage> {
        try await APIClient.shared.request("GET", "/dms/\(dmChannelId)/messages")
    }
}
