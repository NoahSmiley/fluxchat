import Foundation

enum AuthAPI {
    static func signIn(email: String, password: String) async throws -> AuthResponse {
        struct Body: Encodable {
            let email: String
            let password: String
        }
        let response: AuthResponse = try await APIClient.shared.request(
            "POST",
            "/auth/sign-in/email",
            body: Body(email: email, password: password)
        )
        KeychainStore.sessionToken = response.token
        return response
    }

    /// The display name is set to the username.
    static func signUp(email: String, password: String, username: String) async throws -> AuthResponse {
        struct Body: Encodable {
            let email: String
            let password: String
            let name: String
            let username: String
        }
        let response: AuthResponse = try await APIClient.shared.request(
            "POST",
            "/auth/sign-up/email",
            body: Body(email: email, password: password, name: username, username: username)
        )
        KeychainStore.sessionToken = response.token
        return response
    }

    static func signOut() async throws {
        try await APIClient.shared.send("POST", "/auth/sign-out")
        KeychainStore.sessionToken = nil
    }

    static func getSession() async throws -> SessionResponse {
        try await APIClient.shared.request("GET", "/auth/get-session")
    }
}
