import FluxCall
import FluxChat
import FluxProtocol
import Foundation
import QuartzCore

/// A voice room's music on the phone, as the desktop's src/stores/music/store.ts keeps it: the
/// server's queue and timeline (`music_state`, and the room's answer to every change), one search
/// over the library and YouTube, the controls, and this phone's own player (RoomPlayer) following
/// the room's timeline in server time. Anyone in the room plays, pauses, skips, seeks, adds and
/// removes; there are no votes (docs/ARCHITECTURE.md, "Room music").
@MainActor
final class RoomMusicController: ObservableObject {
    /// What this listener hears, for the player's quality line.
    struct Playback: Equatable {
        /// `opus`, `flac`, or a lossy original's codec.
        var codec: String?
        var lossless = false
        var bitrate: Int?
        /// Why it is Opus though this listener chose lossless: `budget`, `share` or `connection`.
        var reason: String?
        /// Waiting for audio that should be playing.
        var buffering = false
        /// The phone can't play what the server sends for this track (YouTube's WebM).
        var unplayable = false
    }

    static let volumeKey = "flux-music-volume"
    static let losslessKey = "flux-music-lossless"
    /// Library results come as you type; YouTube's (seconds, and a process on the server) once you stop.
    static let libraryDelay: Duration = .milliseconds(120)
    static let youtubeDelay: Duration = .milliseconds(700)

    @Published private(set) var channelId: String?
    @Published private(set) var room: RoomMusic?
    @Published private(set) var playback = Playback()
    /// 0 to 1, as the desktop's slider sets it (the square of where the slider is).
    @Published var volume: Double {
        didSet {
            player?.setVolume(volume)
            UserDefaults.standard.set(volume, forKey: Self.volumeKey)
        }
    }
    /// CD-quality FLAC rather than Opus 256, while the room's upload allows it.
    @Published var lossless: Bool {
        didSet {
            player?.setLossless(lossless)
            UserDefaults.standard.set(lossless, forKey: Self.losslessKey)
        }
    }

    @Published private(set) var query = ""
    @Published private(set) var library: [LibraryTrack] = []
    /// `ok`, `off` (no library), `loading`, `unavailable`.
    @Published private(set) var libraryStatus = "ok"
    @Published private(set) var youtube: [YouTubeVideo] = []
    @Published private(set) var youtubeSearching = false
    @Published private(set) var youtubeError: String?
    @Published private(set) var fromLink = false
    /// The last thing the server turned down, in its words.
    @Published var error: String?
    /// Answers to an admin's album requests, by entry.
    @Published private(set) var requested: [String: String] = [:]

    private(set) var clock = MusicClock()
    let me: User
    private let api: APIClient
    private let chat: ChatStore
    private var player: RoomPlayer?
    private var deafened = false
    private var clockTimer: Task<Void, Never>?
    private var libraryTask: Task<Void, Never>?
    private var youtubeTask: Task<Void, Never>?
    private var searchSeq = 0

    init(me: User, api: APIClient, chat: ChatStore) {
        self.me = me
        self.api = api
        self.chat = chat
        let defaults = UserDefaults.standard
        let stored = defaults.object(forKey: Self.volumeKey) as? Double
        volume = stored.map { min(max($0, 0), 1) } ?? 0.5
        lossless = defaults.bool(forKey: Self.losslessKey)
    }

    var serverNow: Double { clock.serverNow() }

    /// The player, for the interop test's probe.
    var currentPlayer: RoomPlayer? { player }

    // MARK: In a room

    func attach(_ channelId: String) {
        guard self.channelId != channelId else { return }
        detach()
        self.channelId = channelId
        room = nil
        playback = Playback()
        error = nil
        let player = RoomPlayer(channelId: channelId, api: api, serverNow: { [weak self] in self?.serverNow ?? Date().timeIntervalSince1970 * 1000 }) { [weak self] status in
            self?.playback = status
        }
        player.setVolume(volume)
        player.setLossless(lossless)
        player.setDeafened(deafened)
        self.player = player
        // The server sends the room's music with the join; this covers a join it saw earlier.
        Task {
            await measureClock()
            guard self.channelId == channelId, room == nil else { return }
            if let state = try? await api.roomMusic(channelId: channelId), self.channelId == channelId, room == nil {
                apply(state, from: "load")
            }
        }
        clockTimer = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(MusicClock.remeasure))
                await self?.measureClock()
            }
        }
    }

    func detach() {
        player?.dispose()
        player = nil
        clockTimer?.cancel()
        clockTimer = nil
        libraryTask?.cancel()
        youtubeTask?.cancel()
        searchSeq += 1
        channelId = nil
        room = nil
        playback = Playback()
        query = ""
        library = []
        youtube = []
        youtubeSearching = false
        youtubeError = nil
        fromLink = false
        error = nil
        requested = [:]
    }

    /// The room's music as the server last said it: an answer to a change, or `music_state`. Both
    /// carry the server's time when they were sent, and one older than what is shown (an answer
    /// that came after the event of the change that followed it) is left out.
    func apply(_ state: RoomMusic, from source: String = "event") {
        #if DEBUG
        trace = Array((trace + ["\(source) \(state.serverTime) \(state.current?.entry.title ?? "-") \(state.current?.loading == true ? "loading" : state.current?.startedAt == nil ? "paused" : "playing")"]).suffix(12))
        #endif
        if let room, state.serverTime > 0, state.serverTime < room.serverTime { return }
        room = state
        player?.setState(state)
    }

    #if DEBUG
    /// What was applied, for the interop test.
    private(set) var trace: [String] = []
    #endif

    func setDeafened(_ deafened: Bool) {
        self.deafened = deafened
        player?.setDeafened(deafened)
    }

    /// A few round trips to the server, keeping the quickest (clock.ts).
    private func measureClock() async {
        var samples: [(sentAt: Double, serverTime: Double, roundTripMs: Double)] = []
        for _ in 0..<MusicClock.samples {
            let sentAt = Date().timeIntervalSince1970 * 1000
            let started = CACurrentMediaTime()
            guard let now = try? await api.musicClock() else { continue }
            samples.append((sentAt, Double(now), (CACurrentMediaTime() - started) * 1000))
        }
        clock.take(samples)
    }

    // MARK: The controls

    var current: MusicCurrent? { room?.current }

    func play() { control("play") }
    func pause() { control("pause") }
    func skip() { control("skip") }
    func seek(_ positionMs: Double) { control("seek", positionMs: Int(positionMs.rounded())) }

    private func control(_ action: String, positionMs: Int? = nil) {
        guard let channelId else { return }
        let entryId = room?.current?.entry.id
        Task {
            do {
                apply(try await api.controlMusic(channelId: channelId, action: action, positionMs: positionMs, entryId: entryId), from: action)
                error = nil
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    func add(_ source: String, id: String, playNow: Bool) {
        guard let channelId else { return }
        Task {
            do {
                apply(try await api.addToQueue(channelId: channelId, source: source, id: id, playNow: playNow), from: "add")
                error = nil
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    func remove(_ entryId: String) {
        guard let channelId else { return }
        Task {
            if let state = try? await api.removeFromQueue(channelId: channelId, entryId: entryId) { apply(state, from: "remove") }
        }
    }

    func retryLossless() {
        player?.retryLossless()
    }

    /// An admin asks for a YouTube track's album in the library.
    func requestAlbum(_ entryId: String) async {
        guard let channelId else { return }
        do {
            let filed = try await api.requestAlbum(channelId: channelId, entryId: entryId)
            requested[entryId] = filed.state == "pending"
                ? "Asked for \(filed.album). It arrives once approved in Volumes."
                : "Asked for \(filed.album). It is on its way to the library."
        } catch {
            requested[entryId] = error.localizedDescription
        }
    }

    /// Whether this person may ask for missing albums: an owner or admin, where requests are set up.
    var mayRequest: Bool {
        let role = chat.members[me.id]?.role
        return (role == "owner" || role == "admin") && room?.requests == true
    }

    // MARK: Search

    func setQuery(_ text: String) {
        query = text
        libraryTask?.cancel()
        youtubeTask?.cancel()
        searchSeq += 1
        let seq = searchSeq
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let channelId else {
            library = []
            youtube = []
            youtubeSearching = false
            youtubeError = nil
            fromLink = false
            return
        }
        // YouTube's answer to the last query goes at once; the library's stays until the next.
        youtube = []
        youtubeSearching = true
        youtubeError = nil
        fromLink = false
        libraryTask = Task {
            try? await Task.sleep(for: Self.libraryDelay)
            guard !Task.isCancelled else { return }
            await searchLibrary(trimmed, channelId: channelId, seq: seq)
        }
        youtubeTask = Task {
            try? await Task.sleep(for: Self.youtubeDelay)
            guard !Task.isCancelled else { return }
            await searchYouTube(trimmed, channelId: channelId, seq: seq)
        }
    }

    /// Return on the keyboard: YouTube at once.
    func searchNow() {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let channelId, youtubeTask != nil else { return }
        youtubeTask?.cancel()
        let seq = searchSeq
        youtubeTask = Task { await searchYouTube(trimmed, channelId: channelId, seq: seq) }
    }

    /// A library still being read, or not answering, is asked again every 2 s for a minute.
    private func searchLibrary(_ query: String, channelId: String, seq: Int, since: Date = Date()) async {
        var status = "unavailable"
        do {
            let found = try await api.searchLibrary(channelId: channelId, query: query)
            status = found.status
            if seq == searchSeq {
                library = found.tracks
                libraryStatus = found.status
            }
        } catch {
            if seq == searchSeq {
                library = []
                libraryStatus = "unavailable"
            }
        }
        if (status == "loading" || status == "unavailable"), seq == searchSeq, Date().timeIntervalSince(since) < 60 {
            try? await Task.sleep(for: .seconds(2))
            guard seq == searchSeq, !Task.isCancelled else { return }
            await searchLibrary(query, channelId: channelId, seq: seq, since: since)
        }
    }

    private func searchYouTube(_ query: String, channelId: String, seq: Int) async {
        youtubeSearching = true
        youtubeError = nil
        defer { if seq == searchSeq { youtubeSearching = false } }
        do {
            let found = try await api.searchYouTube(channelId: channelId, query: query)
            guard seq == searchSeq else { return }
            // Library copies of songs YouTube found join the library's results, once.
            let known = Set(library.map(\.id))
            youtube = found.videos
            fromLink = found.fromLink
            library += found.library.filter { !known.contains($0.id) }
        } catch {
            if seq == searchSeq {
                youtube = []
                youtubeError = error.localizedDescription
            }
        }
    }
}
