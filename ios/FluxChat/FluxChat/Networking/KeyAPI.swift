import Foundation

enum KeyAPI {
    static func setPublicKey(_ publicKey: String) async throws {
        struct Body: Encodable {
            let publicKey: String
        }
        try await APIClient.shared.send("PUT", "/users/me/public-key", body: Body(publicKey: publicKey))
    }

    /// The user's public key as base64(JWK), or nil if they have never published one.
    static func getPublicKey(userId: String) async throws -> String? {
        struct Response: Decodable {
            let publicKey: String?
        }
        let response: Response = try await APIClient.shared.request("GET", "/users/\(userId)/public-key")
        return response.publicKey
    }
}
