import CryptoKit
import Foundation

public struct APIError: Error, Sendable, Equatable, LocalizedError {
    public enum Kind: Sendable, Equatable {
        case unauthorized, forbidden, notFound, badRequest, conflict, server, unreadable
    }

    public let kind: Kind
    /// The server's own words (`{"error": ...}`) when it gave any.
    public let message: String
    public let status: Int?
    /// The error answer's JSON, when it parses (the desktop's `ApiError.body`): what the status alone
    /// doesn't say, such as a `reason`, `reauth`, or the latest `version` beside a 409.
    public let body: JSONValue?

    public var errorDescription: String? { message }

    /// The answer's `reason`, when it names one (`upgrade`, `invalid`, `exists`, `epoch`, `changed`, `busy`).
    public var reason: String? {
        if case .string(let reason) = body?["reason"] { reason } else { nil }
    }

    /// A 403 `{"reauth": true}`: the key change needs a fresh approval with the password.
    public var wantsApproval: Bool {
        status == 403 && body?["reauth"] == .bool(true)
    }

    /// A refusal as the server answered it: its status and its JSON, whose `error` is the message.
    public init(status: Int, body: JSONValue?) {
        if case .string(let error) = body?["error"] {
            self.init(status: status, message: error, body: body)
        } else {
            self.init(status: status, message: nil, body: body)
        }
    }

    init(status: Int, message: String?, body: JSONValue? = nil) {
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
        self.body = body
    }

    init(unreadable: String) {
        kind = .unreadable
        message = unreadable
        status = nil
        body = nil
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

    /// SHA-256 of this client's session token (its UTF-8; none is ""), standard base64 with padding
    /// as btoa makes it: what a computer signs to claim the session (src/lib/api/dmKeys.ts
    /// sessionHash, crates/server/src/routes/keys.rs). Here, beside the token it hashes, which
    /// nothing else in the app can read.
    public func sessionHash() async throws -> String {
        Data(SHA256.hash(data: Data((token ?? "").utf8))).base64EncodedString()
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

    /// Favorites a standard emoji by its character, or takes it back (the server reads both from the body).
    public func setStandardEmojiFavorite(_ emoji: String, favorite: Bool) async throws {
        struct Body: Encodable, Sendable { let emoji: String }
        let _: NoContent = try await request(favorite ? "POST" : "DELETE", "/api/me/emoji-favorites/standard", body: Body(emoji: emoji))
    }

    /// Favorites one of the community's emoji by its id, or takes it back.
    public func setCustomEmojiFavorite(_ id: String, favorite: Bool) async throws {
        let _: NoContent = try await request(favorite ? "POST" : "DELETE", "/api/me/emoji-favorites/custom/\(id.pathSafe)")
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

    /// An embed's picture or video through the server's media proxy. `width` asks for an image
    /// scaled to that many pixels (the server rounds up to a width it keeps, never upscaling).
    public func embedMediaURL(_ media: Embed.Media, width: Int? = nil) -> URL {
        var parts = URLComponents(url: baseURL.appending(path: "api/embed-media/\(media.id)"), resolvingAgainstBaseURL: false)!
        if let width { parts.queryItems = [URLQueryItem(name: "w", value: String(max(1, width)))] }
        return parts.url!
    }

    /// One link's embed, for a message from before the server unfurled its links; nil when the
    /// link has none.
    public func linkPreview(_ url: String) async throws -> Embed? {
        try await request("GET", "/api/link-preview", query: [URLQueryItem(name: "url", value: url)])
    }

    /// Where this person has read to in each channel, with unread and mention counts.
    public func readStates() async throws -> [ReadState] {
        try await request("GET", "/api/me/read-states")
    }

    public func notificationSettings() async throws -> StoredNotificationSettings {
        try await request("GET", "/api/me/notification-settings")
    }

    /// Saves the whole document; the server tells this person's other devices.
    public func saveNotificationSettings(_ settings: NotificationSettings) async throws {
        let _: NoContent = try await request("PUT", "/api/me/notification-settings", body: settings)
    }

    /// Messages newer than `createdAt` (a message's own), oldest first, up to 100: what was missed
    /// while the socket was down. The page's `cursor` is the next `after`.
    public func messages(channelId: String, after createdAt: String) async throws -> MessagesPage {
        try await request("GET", "/api/channels/\(channelId.pathSafe)/messages", query: [URLQueryItem(name: "after", value: createdAt)])
    }

    /// The community's stickers.
    public func stickers(serverId: String) async throws -> [Sticker] {
        try await request("GET", "/api/servers/\(serverId.pathSafe)/stickers")
    }

    /// The server's full-text search over the community's channels, newest first.
    public func search(serverId: String, text: String) async throws -> [Message] {
        struct Results: Decodable { let items: [Message] }
        let results: Results = try await request(
            "GET", "/api/servers/\(serverId.pathSafe)/messages/search", query: [URLQueryItem(name: "q", value: text)]
        )
        return results.items
    }

    /// The newest messages that mention `username` (by name, @everyone and @here aside), as the
    /// desktop's search filter "mentions:" finds them.
    public func mentions(serverId: String, username: String) async throws -> [Message] {
        struct Results: Decodable { let items: [Message] }
        let results: Results = try await request(
            "GET", "/api/servers/\(serverId.pathSafe)/messages/search",
            query: [URLQueryItem(name: "mentions_username", value: username)]
        )
        return results.items
    }

    // MARK: Threads

    /// The community's active threads.
    public func threads(serverId: String) async throws -> [ChatThread] {
        struct Page: Decodable { let items: [ChatThread] }
        let page: Page = try await request("GET", "/api/servers/\(serverId.pathSafe)/threads")
        return page.items
    }

    /// A thread and the message it started from (nil once that message is deleted).
    public func thread(id: String) async throws -> (thread: ChatThread, starter: Message?) {
        // The thread's fields, flattened, beside the message it started from.
        struct Answer: Decodable {
            let thread: ChatThread
            let starter: Message?

            private enum Key: String, CodingKey { case starterMessage }

            init(from decoder: Decoder) throws {
                thread = try ChatThread(from: decoder)
                starter = try? decoder.container(keyedBy: Key.self).decodeIfPresent(Message.self, forKey: .starterMessage)
            }
        }
        let answer: Answer = try await request("GET", "/api/threads/\(id.pathSafe)")
        return (answer.thread, answer.starter)
    }

    /// Starts a thread from a channel's message; `name` blank takes the start of the message.
    public func createThread(channelId: String, messageId: String, name: String?) async throws -> ChatThread {
        struct Body: Encodable {
            let messageId: String
            let name: String?
        }
        return try await request("POST", "/api/channels/\(channelId.pathSafe)/threads", body: Body(messageId: messageId, name: name))
    }

    /// Uploads a file as one multipart part (`POST /api/upload`), streamed from disk so a long video
    /// never sits in memory. `progress` hears the share sent so far, from 0 to 1.
    public func upload(
        file: URL,
        filename: String,
        contentType: String,
        progress: @escaping @Sendable (Double) -> Void = { _ in }
    ) async throws -> UploadedFile {
        let boundary = "flux-\(UUID().uuidString)"
        let body = FileManager.default.temporaryDirectory.appending(path: "upload-\(UUID().uuidString)")
        FileManager.default.createFile(atPath: body.path, contents: nil)
        defer { try? FileManager.default.removeItem(at: body) }
        let out = try FileHandle(forWritingTo: body)
        let safeName = filename.replacingOccurrences(of: "\"", with: "'").components(separatedBy: .newlines).joined()
        try out.write(contentsOf: Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(safeName)\"\r\nContent-Type: \(contentType)\r\n\r\n".utf8))
        let input = try FileHandle(forReadingFrom: file)
        while let chunk = try input.read(upToCount: 1 << 20), !chunk.isEmpty {
            try out.write(contentsOf: chunk)
        }
        try input.close()
        try out.write(contentsOf: Data("\r\n--\(boundary)--\r\n".utf8))
        try out.close()

        var request = URLRequest(url: baseURL.appending(path: "api/upload"), timeoutInterval: 600)
        request.httpMethod = "POST"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        let (data, response) = try await session.upload(for: request, fromFile: body, delegate: UploadProgress(progress))
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw APIError(status: status, body: try? JSONDecoder().decode(JSONValue.self, from: data))
        }
        return try JSONDecoder().decode(UploadedFile.self, from: data)
    }

    // MARK: Transport

    /// `headers`: beside the session's, for the few routes that take one (a key change's grant).
    func request<Response: Decodable>(
        _ method: String,
        _ path: String,
        query: [URLQueryItem] = [],
        body: (some Encodable & Sendable)? = Optional<String>.none,
        headers: [String: String] = [:]
    ) async throws -> Response {
        var parts = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)!
        parts.percentEncodedPath = parts.percentEncodedPath.trimmingSuffix("/") + path
        if !query.isEmpty {
            parts.queryItems = query
            // A query's "+" reads as a space to the server ("+00:00" in a time, "c++" in a search).
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        }
        guard let url = parts.url else { throw APIError(unreadable: "Bad address: \(path)") }

        var request = URLRequest(url: url, timeoutInterval: 30)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }

        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            // The whole answer is kept: a refusal's `reason` or `reauth` says what to do next.
            throw APIError(status: status, body: try? JSONDecoder().decode(JSONValue.self, from: data))
        }
        if let none = NoContent() as? Response { return none }
        do {
            return try JSONDecoder().decode(Response.self, from: data)
        } catch {
            throw APIError(unreadable: "Couldn't read the answer to \(method) \(path): \(error)")
        }
    }
}

/// An answer with nothing to read (204).
public struct NoContent: Decodable, Sendable {
    public init() {}
}

private final class UploadProgress: NSObject, URLSessionTaskDelegate, Sendable {
    let report: @Sendable (Double) -> Void

    init(_ report: @escaping @Sendable (Double) -> Void) {
        self.report = report
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
                    totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        report(Double(totalBytesSent) / Double(max(1, totalBytesExpectedToSend)))
    }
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
