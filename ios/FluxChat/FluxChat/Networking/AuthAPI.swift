import Foundation

enum AuthAPI {
    static func signIn(email: String, password: String) async throws -> AuthResponse {
        struct Body: Encodable {
            let email: String
            let password: String
        }
        return try await APIClient.shared.request(
            "POST",
            "/auth/sign-in/email",
            body: Body(email: email, password: password)
        )
    }

    /// The display name is set to the username.
    static func signUp(email: String, password: String, username: String) async throws -> AuthResponse {
        struct Body: Encodable {
            let email: String
            let password: String
            let name: String
            let username: String
        }
        return try await APIClient.shared.request(
            "POST",
            "/auth/sign-up/email",
            body: Body(email: email, password: password, name: username, username: username)
        )
    }

    static func signOut() async throws {
        try await APIClient.shared.send("POST", "/auth/sign-out")
    }

    /// The user the stored token belongs to, or nil when the token has expired or been revoked
    /// (the server answers `null` rather than 401).
    static func getSession() async throws -> User? {
        let response: SessionResponse? = try await APIClient.shared.request("GET", "/auth/get-session")
        return response?.user
    }
}
