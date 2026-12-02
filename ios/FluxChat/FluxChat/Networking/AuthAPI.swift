import Foundation

/// Sign-in goes through Athion SSO (crates/server/src/routes/sso.rs): the server hands out a
/// one-time code and a login page, the user signs in there in a browser, and the client polls
/// with the code until the server returns a Flux session.
enum AuthAPI {
    struct SSOLogin: Decodable {
        let code: String
        let loginUrl: String
    }

    enum SSOStatus {
        case pending
        case expired
        case complete(user: User, token: String)
    }

    static func startSSO() async throws -> SSOLogin {
        try await APIClient.shared.request("POST", "/auth/sso/initiate")
    }

    static func pollSSO(code: String) async throws -> SSOStatus {
        struct Body: Encodable {
            let code: String
        }
        struct Response: Decodable {
            let status: String?
            let user: User?
            let token: String?
        }
        let response: Response = try await APIClient.shared.request("POST", "/auth/sso/poll", body: Body(code: code))
        if let user = response.user, let token = response.token {
            return .complete(user: user, token: token)
        }
        return response.status == "expired" ? .expired : .pending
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
