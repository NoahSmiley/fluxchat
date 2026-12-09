import Foundation

// The rest of the chat's REST, as the desktop calls it (src/lib/api/index.ts): pins, jumping back
// through history, polls, threads' lists and following, the filtered search and GIFs.

/// A poll as its author posts it, in `send_message` (crates/server/src/polls.rs NewPoll): the
/// message's text is then its question.
public struct NewPoll: Codable, Sendable, Equatable {
    public var question: String
    public var answers: [String]
    public var multi: Bool
    /// One of the server's durations: 1, 4, 8, 24, 72 or 168.
    public var durationHours: Int

    public init(question: String, answers: [String], multi: Bool = false, durationHours: Int = 24) {
        self.question = question
        self.answers = answers
        self.multi = multi
        self.durationHours = durationHours
    }
}

/// What the server's search takes (GET /api/servers/{id}/messages/search): words, and the
/// filters the desktop's search field turns into tags. Dates are a day, "2026-12-09".
public struct MessageSearch: Sendable, Equatable {
    public var text: String
    public var senderId: String?
    public var channelId: String?
    /// link, image, video, sound or file.
    public var has: String?
    public var mentionsUsername: String?
    public var before: String?
    public var on: String?
    public var after: String?

    public init(text: String = "", senderId: String? = nil, channelId: String? = nil, has: String? = nil,
                mentionsUsername: String? = nil, before: String? = nil, on: String? = nil, after: String? = nil) {
        self.text = text
        self.senderId = senderId
        self.channelId = channelId
        self.has = has
        self.mentionsUsername = mentionsUsername
        self.before = before
        self.on = on
        self.after = after
    }

    /// Something to search for: words or a filter (the server answers 400 for neither).
    public var isEmpty: Bool { queryItems.isEmpty }

    /// The query as the desktop writes it: snake_case names, only what is set.
    public var queryItems: [URLQueryItem] {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let pairs: [(String, String?)] = [
            ("q", text.isEmpty ? nil : text), ("sender_id", senderId), ("channel_id", channelId), ("has", has),
            ("mentions_username", mentionsUsername), ("before", before), ("on", on), ("after", after),
        ]
        return pairs.compactMap { name, value in
            guard let value, !value.isEmpty else { return nil }
            return URLQueryItem(name: name, value: value)
        }
    }
}

/// A GIF as the server hands it (crates/server/src/gifs): only Flux media ids, never the
/// provider's addresses. A message that sends it says its `url`.
public struct Gif: Codable, Sendable, Equatable, Identifiable {
    public struct Media: Codable, Sendable, Equatable {
        /// The media proxy's: `/api/embed-media/{id}`.
        public let id: String
        public let width: Int
        public let height: Int
        public let contentType: String

        public init(id: String, width: Int, height: Int, contentType: String) {
            self.id = id
            self.width = width
            self.height = height
            self.contentType = contentType
        }
    }

    public let id: String
    public let title: String
    public let url: String
    /// The picker's animation.
    public let preview: Media
    /// The message's: an MP4 played as a looping, muted video.
    public let full: Media

    public init(id: String, title: String, url: String, preview: Media, full: Media) {
        self.id = id
        self.title = title
        self.url = url
        self.preview = preview
        self.full = full
    }
}

public struct GifPage: Decodable, Sendable, Equatable {
    public let gifs: [Gif]
    /// The page to ask for next, if there is one.
    public let next: Int?
}

/// Whether the server has GIFs on; the provider's name, which the search field names.
public struct GifStatus: Decodable, Sendable, Equatable {
    public let enabled: Bool
    public let provider: String?
    /// For admins while GIFs are off: the server needs a key.
    public let keyMissing: Bool

    private enum CodingKeys: String, CodingKey { case enabled, provider, keyMissing }

    public init(enabled: Bool, provider: String? = nil, keyMissing: Bool = false) {
        self.enabled = enabled
        self.provider = provider
        self.keyMissing = keyMissing
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = try c.decode(Bool.self, forKey: .enabled)
        provider = try c.decodeIfPresent(String.self, forKey: .provider)
        keyMissing = try c.decodeIfPresent(Bool.self, forKey: .keyMissing) ?? false
    }
}

/// Someone's favorite GIFs: every id (newest first), and those the provider still has.
public struct GifFavorites: Decodable, Sendable, Equatable {
    public let ids: [String]
    public let gifs: [Gif]

    public init(ids: [String], gifs: [Gif]) {
        self.ids = ids
        self.gifs = gifs
    }
}

/// A page of a channel's archived threads; `cursor` asks for the next.
public struct ThreadPage: Decodable, Sendable, Equatable {
    public let items: [ChatThread]
    public let cursor: String?
    public let hasMore: Bool

    public init(items: [ChatThread], cursor: String?, hasMore: Bool) {
        self.items = items
        self.cursor = cursor
        self.hasMore = hasMore
    }

    private enum CodingKeys: String, CodingKey { case items, cursor, hasMore }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        items = try c.decode([ChatThread].self, forKey: .items)
        cursor = try c.decodeIfPresent(String.self, forKey: .cursor)
        hasMore = try c.decodeIfPresent(Bool.self, forKey: .hasMore) ?? false
    }
}

extension APIClient {
    // MARK: Pins

    /// A channel's pinned messages, the latest pin first.
    public func pins(channelId: String) async throws -> [Message] {
        try await request("GET", "/api/channels/\(channelId.pathSafe)/pins")
    }

    // MARK: Jumping

    /// Every message before `cursor` (the oldest held, or none: from the newest) back to the time
    /// `backTo` and a few before it, oldest first: at most 1000, the newest of them, so it always
    /// joins on to what is held. `cursor` and `hasMore` work as for a page.
    public func messages(channelId: String, before cursor: String?, backTo: String) async throws -> MessagesPage {
        var query = [URLQueryItem(name: "back_to", value: backTo)]
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        return try await request("GET", "/api/channels/\(channelId.pathSafe)/messages", query: query)
    }

    // MARK: Polls

    /// A poll as this person may see it now: asked for when its time is up and the results
    /// haven't come.
    public func poll(messageId: String) async throws -> Poll {
        try await request("GET", "/api/messages/\(messageId.pathSafe)/poll")
    }

    // MARK: Threads

    /// A page of a channel's archived threads, those whose names hold `search` with it, after
    /// `before` (a page's cursor).
    public func archivedThreads(serverId: String, channelId: String, before: String? = nil, search: String? = nil) async throws -> ThreadPage {
        var query = [URLQueryItem(name: "channel_id", value: channelId), URLQueryItem(name: "archived", value: "true")]
        if let before { query.append(URLQueryItem(name: "before", value: before)) }
        if let search, !search.isEmpty { query.append(URLQueryItem(name: "q", value: search)) }
        return try await request("GET", "/api/servers/\(serverId.pathSafe)/threads", query: query)
    }

    public func followThread(_ id: String, follow: Bool) async throws {
        let _: NoContent = try await request(follow ? "PUT" : "DELETE", "/api/threads/\(id.pathSafe)/follow")
    }

    /// Its creator and admins rename it.
    public func renameThread(_ id: String, to name: String) async throws -> ChatThread {
        struct Body: Encodable { let name: String }
        return try await request("PATCH", "/api/threads/\(id.pathSafe)", body: Body(name: name))
    }

    /// Admins delete it, with its messages.
    public func deleteThread(_ id: String) async throws {
        let _: NoContent = try await request("DELETE", "/api/threads/\(id.pathSafe)")
    }

    // MARK: Search

    /// The server's search with the desktop's filters, newest first.
    public func search(serverId: String, _ search: MessageSearch) async throws -> [Message] {
        struct Results: Decodable { let items: [Message] }
        let results: Results = try await request(
            "GET", "/api/servers/\(serverId.pathSafe)/messages/search", query: search.queryItems
        )
        return results.items
    }

    // MARK: GIFs

    public func gifStatus() async throws -> GifStatus {
        try await request("GET", "/api/gifs")
    }

    /// Trending GIFs, or with `query` a search for them, a page at a time from 1.
    public func gifs(query: String?, page: Int = 1) async throws -> GifPage {
        var items = [URLQueryItem(name: "page", value: String(page))]
        let text = query?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !text.isEmpty { items.append(URLQueryItem(name: "q", value: String(text.prefix(100)))) }
        return try await request("GET", text.isEmpty ? "/api/gifs/trending" : "/api/gifs/search", query: items)
    }

    public func gifFavorites() async throws -> GifFavorites {
        try await request("GET", "/api/me/gif-favorites")
    }

    public func setGifFavorite(_ id: String, favorite: Bool) async throws {
        struct Body: Encodable { let id: String }
        if favorite {
            let _: NoContent = try await request("POST", "/api/me/gif-favorites", body: Body(id: id))
        } else {
            let _: NoContent = try await request("DELETE", "/api/me/gif-favorites/\(id.pathSafe)")
        }
    }

    /// Tells the server a GIF is going into a channel (never a DM): it tells the provider, and
    /// has the GIF's embed ready under its link as the message lands. The link to send.
    public func shareGif(_ id: String, query: String) async throws -> String {
        struct Body: Encodable {
            let id: String
            let q: String
        }
        struct Shared: Decodable { let url: String }
        let shared: Shared = try await request("POST", "/api/gifs/share", body: Body(id: id, q: query))
        return shared.url
    }

    /// A GIF's animation through the server's media proxy.
    public func gifMediaURL(_ media: Gif.Media) -> URL {
        baseURL.appending(path: "api/embed-media/\(media.id)")
    }
}
