import Foundation

enum UserAPI {
    /// PATCH /users/me. Fields left nil are not sent and stay unchanged.
    static func updateProfile(username: String? = nil, image: String? = nil) async throws -> User {
        struct Body: Encodable {
            let username: String?
            let image: String?
        }
        return try await APIClient.shared.request(
            "PATCH",
            "/users/me",
            body: Body(username: username, image: image)
        )
    }
}
