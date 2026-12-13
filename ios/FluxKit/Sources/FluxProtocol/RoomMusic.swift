import Foundation

// A voice room's music and soundboard as the server sends them (crates/server/src/music/,
// crates/server/src/routes/music.rs and soundboard.rs; the desktop's types in src/types/shared.ts).
// Music is only for the people in the room: every route answers 403 to anyone else.

/// What a file is: `codec` as Jellyfin's probe names it (`flac`, `mp3`, `opus`), lossless or not.
public struct AudioQuality: Codable, Sendable, Equatable {
    public var codec: String?
    public var lossless: Bool
    public var bitDepth: Int?
    public var sampleRate: Int?
    public var channels: Int?
    /// Bits per second, when known.
    public var bitrate: Int?

    public init(codec: String? = nil, lossless: Bool = false, bitDepth: Int? = nil, sampleRate: Int? = nil,
                channels: Int? = nil, bitrate: Int? = nil) {
        self.codec = codec
        self.lossless = lossless
        self.bitDepth = bitDepth
        self.sampleRate = sampleRate
        self.channels = channels
        self.bitrate = bitrate
    }
}

/// Someone who did something to a room's music.
public struct MusicBy: Codable, Sendable, Equatable {
    public let userId: String
    public let username: String

    public init(userId: String, username: String) {
        self.userId = userId
        self.username = username
    }
}

/// One track in a room: the current one or one waiting.
public struct MusicEntry: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    /// `library` or `youtube`.
    public let source: String
    /// The library item id, or the YouTube video id.
    public let sourceId: String
    public let title: String
    public let artist: String
    public let album: String?
    public let durationMs: Int
    public let quality: AudioQuality?
    public let addedBy: String
    public let addedByName: String
    /// The cover: a library image on the Flux server, or the video's thumbnail.
    public let art: String?
    /// The gain that brings the track to -18 LUFS, in dB; and its album's, for album order.
    public let gain: Double?
    public let albumGain: Double?
    public let albumId: String?

    public init(id: String, source: String = "library", sourceId: String = "", title: String, artist: String,
                album: String? = nil, durationMs: Int, quality: AudioQuality? = nil, addedBy: String,
                addedByName: String, art: String? = nil, gain: Double? = nil, albumGain: Double? = nil, albumId: String? = nil) {
        self.id = id
        self.source = source
        self.sourceId = sourceId
        self.title = title
        self.artist = artist
        self.album = album
        self.durationMs = durationMs
        self.quality = quality
        self.addedBy = addedBy
        self.addedByName = addedByName
        self.art = art
        self.gain = gain
        self.albumGain = albumGain
        self.albumId = albumId
    }

    public var isYouTube: Bool { source == "youtube" }
}

/// The track playing: position 0 plays at server time `startedAt`; `pausedAt` while paused.
public struct MusicCurrent: Codable, Sendable, Equatable {
    public let entry: MusicEntry
    public let startedAt: Int64?
    public let pausedAt: Int64?
    /// Waiting for its audio: a YouTube fetch, or the library track's Opus copy.
    public let loading: Bool
    /// Who started it (played it now, added it to a quiet room, skipped to it); absent when it came
    /// up in turn.
    public let startedBy: MusicBy?
    /// Its last pause or resume; `by` is absent when Flux paused it (nobody left to hear it).
    public let toggled: Toggle?

    public struct Toggle: Codable, Sendable, Equatable {
        public let paused: Bool
        public let by: MusicBy?

        public init(paused: Bool, by: MusicBy?) {
            self.paused = paused
            self.by = by
        }
    }

    public init(entry: MusicEntry, startedAt: Int64?, pausedAt: Int64?, loading: Bool = false,
                startedBy: MusicBy? = nil, toggled: Toggle? = nil) {
        self.entry = entry
        self.startedAt = startedAt
        self.pausedAt = pausedAt
        self.loading = loading
        self.startedBy = startedBy
        self.toggled = toggled
    }

    private enum CodingKeys: String, CodingKey { case entry, startedAt, pausedAt, loading, startedBy, toggled }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        entry = try c.decode(MusicEntry.self, forKey: .entry)
        startedAt = try c.decodeIfPresent(Int64.self, forKey: .startedAt)
        pausedAt = try c.decodeIfPresent(Int64.self, forKey: .pausedAt)
        loading = try c.decodeIfPresent(Bool.self, forKey: .loading) ?? false
        startedBy = try c.decodeIfPresent(MusicBy.self, forKey: .startedBy)
        toggled = try c.decodeIfPresent(Toggle.self, forKey: .toggled)
    }

    /// Paused (not merely waiting for its audio).
    public var isPaused: Bool { startedAt == nil && !loading }
}

/// A voice room's music: what plays, what waits, and what the room says.
public struct RoomMusic: Codable, Sendable, Equatable {
    public let current: MusicCurrent?
    public let queue: [MusicEntry]
    public let notice: Notice?
    /// The server's time when this was sent.
    public let serverTime: Int64
    /// Admins can ask for a missing album.
    public let requests: Bool
    /// The server has a library at all.
    public let library: Bool
    /// A screen share is live: lossless listeners get Opus meanwhile.
    public let share: Bool
    /// The entries' gains are volume matching's: to -14 LUFS, turned up only under a true peak of
    /// -1 dBTP, safe to turn a track up by. Older servers sent gains to -18 LUFS with no peak known.
    public let peakSafeGains: Bool

    public struct Notice: Codable, Sendable, Equatable {
        public let text: String
        public let at: Int64
    }

    public init(current: MusicCurrent?, queue: [MusicEntry], notice: Notice? = nil, serverTime: Int64 = 0,
                requests: Bool = false, library: Bool = true, share: Bool = false, peakSafeGains: Bool = false) {
        self.current = current
        self.queue = queue
        self.notice = notice
        self.serverTime = serverTime
        self.requests = requests
        self.library = library
        self.share = share
        self.peakSafeGains = peakSafeGains
    }

    private enum CodingKeys: String, CodingKey { case current, queue, notice, serverTime, requests, library, share, peakSafeGains }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        current = try c.decodeIfPresent(MusicCurrent.self, forKey: .current)
        queue = try c.decodeIfPresent([MusicEntry].self, forKey: .queue) ?? []
        notice = try c.decodeIfPresent(Notice.self, forKey: .notice)
        serverTime = try c.decodeIfPresent(Int64.self, forKey: .serverTime) ?? 0
        requests = try c.decodeIfPresent(Bool.self, forKey: .requests) ?? false
        library = try c.decodeIfPresent(Bool.self, forKey: .library) ?? false
        share = try c.decodeIfPresent(Bool.self, forKey: .share) ?? false
        peakSafeGains = try c.decodeIfPresent(Bool.self, forKey: .peakSafeGains) ?? false
    }
}

/// A library track as search shows it.
public struct LibraryTrack: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let artist: String
    public let album: String?
    public let durationMs: Int?
    public let art: String?
    public let quality: AudioQuality

    public init(id: String, title: String, artist: String, album: String? = nil, durationMs: Int? = nil,
                art: String? = nil, quality: AudioQuality = AudioQuality()) {
        self.id = id
        self.title = title
        self.artist = artist
        self.album = album
        self.durationMs = durationMs
        self.art = art
        self.quality = quality
    }
}

/// A YouTube video as search shows it.
public struct YouTubeVideo: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let channel: String
    public let durationMs: Int?
    public let thumbnail: String
}

/// The library's half of a search. `status`: `ok`, `off` (no library on this server), `loading`
/// (its first read isn't done) or `unavailable` (it couldn't be read).
public struct LibrarySearch: Decodable, Sendable, Equatable {
    public let tracks: [LibraryTrack]
    public let status: String
}

/// YouTube's half: its videos, the library's copies of songs it found, and whether the query was
/// a link.
public struct YouTubeSearch: Decodable, Sendable, Equatable {
    public let videos: [YouTubeVideo]
    public let library: [LibraryTrack]
    public let fromLink: Bool
}

/// A stream the server granted one listener (`Delivered`).
public struct StreamGrant: Decodable, Sendable, Equatable {
    public let url: String
    /// `opus` (everyone's) or `lossless`.
    public let quality: String
    /// `opus`, `flac`, or a lossy original's codec (`mp3`, `aac`); YouTube's whatever it is.
    public let codec: String
    public let lossless: Bool
    public let bitrate: Int
    /// Why it is Opus when lossless was asked for: `budget` or `share`.
    public let reason: String?
}

/// A sound on the community's soundboard.
public struct SoundboardSound: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let serverId: String
    public let name: String
    public let emoji: String?
    public let audioAttachmentId: String
    public let audioFilename: String
    public let volume: Double
    public let createdBy: String
    public let creatorUsername: String
    public let createdAt: String
    public var favorited: Bool
}

/// Gateway events about a room's music and soundboard.
public enum RoomEvent: Sendable, Equatable {
    /// The room's music changed (sent to the people in it, and with every voice join).
    case musicState(channelId: String, state: RoomMusic)
    /// Someone in the room played a sound for everyone.
    case soundboardPlay(channelId: String, soundId: String, audioAttachmentId: String, audioFilename: String,
                        volume: Double, username: String)

    public var channelId: String {
        switch self {
        case let .musicState(id, _), let .soundboardPlay(id, _, _, _, _, _): id
        }
    }

    private enum Key: String, CodingKey {
        case channelId, state, soundId, audioAttachmentId, audioFilename, volume, username
    }

    static func decode(_ type: String, from decoder: Decoder) throws -> RoomEvent? {
        let c = try decoder.container(keyedBy: Key.self)
        switch type {
        case "music_state":
            return .musicState(channelId: try c.decode(String.self, forKey: .channelId),
                               state: try c.decode(RoomMusic.self, forKey: .state))
        case "soundboard_play":
            return .soundboardPlay(
                channelId: try c.decode(String.self, forKey: .channelId),
                soundId: try c.decode(String.self, forKey: .soundId),
                audioAttachmentId: try c.decode(String.self, forKey: .audioAttachmentId),
                audioFilename: try c.decode(String.self, forKey: .audioFilename),
                volume: try c.decodeIfPresent(Double.self, forKey: .volume) ?? 1,
                username: try c.decodeIfPresent(String.self, forKey: .username) ?? ""
            )
        default:
            return nil
        }
    }
}

extension APIClient {
    /// The server's time, for measuring this phone's clock against it (`GET /api/music/clock`).
    public func musicClock() async throws -> Int64 {
        struct Answer: Decodable { let now: Int64 }
        let answer: Answer = try await request("GET", "/api/music/clock")
        return answer.now
    }

    public func roomMusic(channelId: String) async throws -> RoomMusic {
        try await request("GET", "/api/music/rooms/\(channelId.pathSafe)")
    }

    public func searchLibrary(channelId: String, query: String) async throws -> LibrarySearch {
        try await request("GET", "/api/music/rooms/\(channelId.pathSafe)/search", query: [URLQueryItem(name: "q", value: query)])
    }

    public func searchYouTube(channelId: String, query: String) async throws -> YouTubeSearch {
        try await request("GET", "/api/music/rooms/\(channelId.pathSafe)/youtube", query: [URLQueryItem(name: "q", value: query)])
    }

    /// Adds a library track or a YouTube video (`source`), at the end of the queue or, with
    /// `playNow`, in place of what plays. The server answers 409 with its words when it won't.
    public func addToQueue(channelId: String, source: String, id: String, playNow: Bool) async throws -> RoomMusic {
        struct Body: Encodable {
            let source: String
            let id: String
            let playNow: Bool
        }
        return try await request("POST", "/api/music/rooms/\(channelId.pathSafe)/queue", body: Body(source: source, id: id, playNow: playNow))
    }

    /// Takes an entry out of the queue (the current one is skipped).
    public func removeFromQueue(channelId: String, entryId: String) async throws -> RoomMusic {
        try await request("DELETE", "/api/music/rooms/\(channelId.pathSafe)/queue/\(entryId.pathSafe)")
    }

    /// `play`, `pause`, `seek` (with `positionMs`) or `skip`, for the whole room. `entryId` is the
    /// track meant: one that changed meanwhile is refused (409) rather than applied to the next.
    public func controlMusic(channelId: String, action: String, positionMs: Int? = nil, entryId: String?) async throws -> RoomMusic {
        struct Body: Encodable {
            let action: String
            let positionMs: Int?
            let entryId: String?
        }
        return try await request("POST", "/api/music/rooms/\(channelId.pathSafe)/control",
                                 body: Body(action: action, positionMs: positionMs, entryId: entryId))
    }

    /// A URL for this listener to stream the current or next entry, signed for them alone.
    /// `canOpus` false (a player without Ogg Opus) gets the lossless feed whatever the budget.
    public func musicStream(channelId: String, entryId: String, lossless: Bool, canOpus: Bool) async throws -> StreamGrant {
        struct Body: Encodable {
            let entryId: String
            let quality: String
            let canOpus: Bool
        }
        return try await request("POST", "/api/music/rooms/\(channelId.pathSafe)/stream",
                                 body: Body(entryId: entryId, quality: lossless ? "lossless" : "opus", canOpus: canOpus))
    }

    /// A library cover at `pixels` wide (the server keeps 96, 320 and 640); other art as it is.
    public func musicArt(_ art: String?, pixels: Int) -> URL? {
        guard let art, var parts = URLComponents(string: art) else { return nil }
        guard art.contains("/api/music/art/") else { return parts.url }
        parts.queryItems = [URLQueryItem(name: "w", value: String(pixels))]
        return parts.url
    }

    /// What an admin's request for a YouTube track's album became (athion-books' `state`:
    /// `pending` while it waits for the owner).
    public struct AlbumRequest: Decodable, Sendable {
        public let album: String
        public let artist: String
        public let state: String
    }

    /// An admin asks for a YouTube entry's album in the library (MusicBrainz, then athion-books).
    public func requestAlbum(channelId: String, entryId: String) async throws -> AlbumRequest {
        struct Body: Encodable { let entryId: String }
        return try await request("POST", "/api/music/rooms/\(channelId.pathSafe)/request", body: Body(entryId: entryId))
    }

    public func soundboard(serverId: String) async throws -> [SoundboardSound] {
        try await request("GET", "/api/servers/\(serverId.pathSafe)/soundboard")
    }

    public func setSoundFavorite(serverId: String, soundId: String, favorite: Bool) async throws {
        let _: NoContent = try await request(favorite ? "POST" : "DELETE", "/api/servers/\(serverId.pathSafe)/soundboard/\(soundId.pathSafe)/favorite")
    }

    /// A sound's audio. Serving needs no session: the attachment's random id is the capability.
    public func soundURL(attachmentId: String, filename: String) -> URL {
        baseURL.appending(path: "api/files/\(attachmentId)/\(filename)")
    }
}
