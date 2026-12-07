import Foundation

public struct APIError: Error, Sendable, Equatable, LocalizedError {
    public enum Kind: Sendable, Equatable {
        case unauthorized, forbidden, notFound, badRequest, conflict, server, unreadable
    }

    public let kind: Kind
    /// The server's own words (`{"error": ...}`) when it gave any.
    public let message: String
    public let status: Int?

    public var errorDescription: String? { message }

    init(status: Int, message: String?) {
        self.status = status
        switch status {
        case 400: kind = .badRequest
        case 401: kind = .unauthorized
        case 403: kind = .forbidden
        case 404: kind = .notFound
        case 409: kind = .conflict
        default: kind = .server
        }
        self.message = message ?? "The server answered \(status)."
    }

    init(unreadable: String) {
        kind = .unreadable
        message = unreadable
        status = nil
    }
}

/// REST against one Flux server (`/api`), as one signed-in person or none. A session makes its
/// own client with its token, so a token never outlives the sign-in it belongs to.
public final class APIClient: Sendable {
    public let baseURL: URL
    private let token: String?
    private let session: URLSession

    public init(baseURL: URL, token: String? = nil, session: URLSession = .shared) {
        self.baseURL = baseURL
        self.token = token
        self.session = session
    }

    public func signedIn(as token: String) -> APIClient {
        APIClient(baseURL: baseURL, token: token, session: session)
    }

    /// The gateway's address: the same host, `ws` or `wss`.
    public var gatewayURL: URL {
        var parts = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)!
        parts.scheme = parts.scheme == "https" ? "wss" : "ws"
        parts.path = "/gateway"
        parts.query = nil
        return parts.url!
    }

    // MARK: Sign-in

    /// The signed-in person, or nil when the token has expired or been signed out (the server
    /// answers `null` rather than 401).
    public func currentUser() async throws -> User? {
        struct Envelope: Decodable { let user: User }
        let envelope: Envelope? = try await request("GET", "/api/auth/get-session")
        return envelope?.user
    }

    /// Starts Athion sign-in: a one-time code and the page to approve it on.
    public func startSignIn() async throws -> SSOLogin {
        try await request("POST", "/api/auth/sso/initiate")
    }

    public func pollSignIn(code: String) async throws -> SSOPoll {
        struct Body: Encodable { let code: String }
        struct Answer: Decodable {
            let status: String?
            let user: User?
            let token: String?
        }
        let answer: Answer = try await request("POST", "/api/auth/sso/poll", body: Body(code: code))
        if let user = answer.user, let token = answer.token {
            return .complete(SignedIn(user: user, token: token))
        }
        return answer.status == "expired" ? .expired : .waiting(answer.status ?? "pending")
    }

    /// Development servers only (an auth secret starting `test-`): signs in without Athion.
    public func signInLocally(username: String) async throws -> SignedIn {
        struct Body: Encodable {
            let email: String
            let username: String
        }
        // The desktop's dev sign-in makes the same email, so one name is one account in both apps.
        return try await request("POST", "/api/auth/test-signup", body: Body(email: "\(username.lowercased())@flux.local", username: username))
    }

    public func signOut() async throws {
        let _: JSONValue? = try await request("POST", "/api/auth/sign-out")
    }

    // MARK: The community

    public func servers() async throws -> [Server] {
        try await request("GET", "/api/servers")
    }

    public func channels(serverId: String) async throws -> [Channel] {
        try await request("GET", "/api/servers/\(serverId.pathSafe)/channels")
    }

    public func members(serverId: String) async throws -> [Member] {
        try await request("GET", "/api/servers/\(serverId.pathSafe)/members")
    }

    public func customEmojis(serverId: String) async throws -> [CustomEmoji] {
        try await request("GET", "/api/servers/\(serverId.pathSafe)/emojis")
    }

    public func emojiFavorites() async throws -> EmojiFavorites {
        try await request("GET", "/api/me/emoji-favorites")
    }

    /// The newest page of a channel's history, or the page before `cursor`.
    public func messages(channelId: String, before cursor: String? = nil) async throws -> MessagesPage {
        let query = cursor.map { [URLQueryItem(name: "cursor", value: $0)] } ?? []
        return try await request("GET", "/api/channels/\(channelId.pathSafe)/messages", query: query)
    }

    /// An uploaded file. Serving needs no session: the attachment's random id is the capability.
    public func fileURL(_ attachment: Attachment) -> URL {
        baseURL.appending(path: "api/files/\(attachment.id)/\(attachment.filename)")
    }

    // MARK: Transport

    func request<Response: Decodable>(
        _ method: String,
        _ path: String,
        query: [URLQueryItem] = [],
        body: (some Encodable & Sendable)? = Optional<String>.none
    ) async throws -> Response {
        var parts = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)!
        parts.percentEncodedPath = parts.percentEncodedPath.trimmingSuffix("/") + path
        if !query.isEmpty { parts.queryItems = query }
        guard let url = parts.url else { throw APIError(unreadable: "Bad address: \(path)") }

        var request = URLRequest(url: url, timeoutInterval: 30)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }

        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw APIError(status: status, message: try? JSONDecoder().decode(Problem.self, from: data).error)
        }
        do {
            return try JSONDecoder().decode(Response.self, from: data)
        } catch {
            throw APIError(unreadable: "Couldn't read the answer to \(method) \(path): \(error)")
        }
    }
}

/// The server's error answers: `{"error": "..."}`.
private struct Problem: Decodable {
    let error: String?
}

extension String {
    /// The string as one path segment: ids are UUIDs, but nothing else may break the path.
    var pathSafe: String {
        addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._~"))) ?? self
    }

    func trimmingSuffix(_ suffix: String) -> String {
        hasSuffix(suffix) ? String(dropLast(suffix.count)) : self
    }
}
