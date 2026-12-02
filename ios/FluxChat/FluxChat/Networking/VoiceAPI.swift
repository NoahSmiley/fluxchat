import Foundation

struct VoiceCredentials: Decodable {
    let token: String
    /// The LiveKit server URL.
    let url: String
}

enum VoiceAPI {
    static func getToken(channelId: String) async throws -> VoiceCredentials {
        struct Body: Encodable {
            let channelId: String
            let viewer: Bool
        }
        return try await APIClient.shared.request(
            "POST",
            "/voice/token",
            body: Body(channelId: channelId, viewer: false)
        )
    }
}
