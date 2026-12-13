import AVFoundation
import FluxCall
import FluxProtocol
import Foundation
import QuartzCore

/// Plays a voice room's music on this phone in step with everyone else in the room: the desktop's
/// src/stores/music/player.ts with AVPlayer in place of an `<audio>` element. The server says when
/// each track's position 0 plays (server time, MusicClock); every 200 ms the player compares where
/// it is with that, and seeks or nudges its rate (MusicSync's rules, pitch kept). Starts are
/// scheduled on the host clock (`setRate(_:time:atHostTime:)`), so a track that starts for the room
/// starts here at that instant, and the next one waits preloaded and starts the moment the last
/// ends. A lossless stream that can't keep up on this connection drops to Opus for this listener.
///
/// What it plays: Ogg Opus where AVFoundation opens Ogg (iOS 26), else the lossless feed, which the
/// server gives a player without Opus whatever the budget; FLAC in MP4, MP3 and AAC as they come.
/// YouTube's WebM it can't open: such a track says so and stays silent here.
@MainActor
final class RoomPlayer {
    static let tickMs = 200.0
    /// How long a rate correction may take before the player jumps instead.
    static let nudgePatienceMs = 4000.0
    /// After a start or a jump the player settles this long before it is measured or corrected.
    static let settleMs = 800.0
    /// The most a seek's lead may be, and what it is first thought to take.
    static let maxLeadMs = 10_000.0
    static let firstLeadMs = 250.0
    /// A check finds the player fed while what is loaded grew within this long.
    static let fedMs = 2000.0
    static let checksKept = 100
    /// A player that stands still this long is asked for again: with nothing coming, or at all.
    static let stillMs = 5000.0
    static let stillFedMs = 10_000.0
    static let seekLimitMs = 20_000.0
    static let retryMs = [1000.0, 2000.0, 4000.0, 5000.0]
    static let maxRetries = 12
    /// How far ahead of a track's end its successor's start is scheduled, and its stream loaded.
    static let handoverAheadMs = 1500.0
    static let preloadMs = 15_000.0

    /// Whether AVFoundation here opens the server's Opus copies (Ogg).
    static let canPlayOpus = AVURLAsset.audiovisualMIMETypes().contains("audio/ogg")

    /// One track's player and the stream it plays.
    @MainActor final class Slot {
        /// Its entry as the room last sent it (its gain may come once it is measured).
        var entry: MusicEntry
        let player = AVPlayer()
        var grant: StreamGrant?
        var drifts: [Double] = []
        var correcting = false
        var nudging: (drift: Double, since: Double, rate: Double)?
        /// When it last started or jumped (ms, media time); nil while paused.
        var since: Double?
        var checks: [MusicSync.Check] = []
        var lastPosition: Double?
        var lastCheckAt = 0.0
        var loaded = 0.0
        var fedAt = 0.0
        var stillSince: Double?
        var retrying = false
        var retries = 0
        /// A start or a jump waiting for its instant, and what it waits to play.
        var scheduled = false
        var seeking = false
        var learning: (kind: String, at: Double)?
        var failures = 0
        var unplayable = false
        var disposed = false
        var observers: [NSObjectProtocol] = []
        /// Counts starts, jumps and seeks: one that finishes after another began changes nothing.
        private(set) var turn = 0

        /// When the turn began (media time), so one that never finishes is given up on.
        var turnAt = 0.0

        func nextTurn() -> Int {
            turn += 1
            turnAt = mediaNowMs()
            return turn
        }
        #if DEBUG
        var tap: MusicTap?
        #endif

        init(entry: MusicEntry) {
            self.entry = entry
            player.automaticallyWaitsToMinimizeStalling = false
            player.actionAtItemEnd = .pause
            player.volume = 0
        }

        var item: AVPlayerItem? { player.currentItem }
        var currentMs: Double { player.currentTime().seconds.isFinite ? player.currentTime().seconds * 1000 : 0 }
        var paused: Bool { player.rate == 0 }
        var ready: Bool { item?.status == .readyToPlay }

        /// Seconds loaded, in all ranges: it grows only while data comes.
        var loadedSeconds: Double {
            (item?.loadedTimeRanges ?? []).reduce(0) { $0 + $1.timeRangeValue.duration.seconds }
        }

        /// A start or a jump, playing from `at` (media time): it settles from then before it is
        /// corrected, and its first move is no measure.
        func restarted(_ kind: String, at: Double = mediaNowMs()) {
            since = at
            drifts = []
            learning = (kind, at)
            lastPosition = nil
        }

        func dispose() {
            disposed = true
            player.pause()
            player.replaceCurrentItem(with: nil)
            for observer in observers { NotificationCenter.default.removeObserver(observer) }
            observers = []
        }
    }

    private let channelId: String
    private let api: APIClient
    private let serverNow: () -> Double
    private let report: (RoomMusicController.Playback) -> Void
    private var music: RoomMusic?
    private(set) var current: Slot?
    private var next: Slot?
    private var timer: Timer?
    private var volume = 0.5
    private var deafened = false
    private var wantsLossless = false
    private var fellBack = false
    private var share = false
    /// The room's gains are volume matching's, safe to turn a track up by.
    private var peakSafe = false
    private var before: MusicEntry?
    private var seekLeadMs = RoomPlayer.firstLeadMs
    private var lastStatus = RoomMusicController.Playback()

    init(channelId: String, api: APIClient, serverNow: @escaping () -> Double,
         report: @escaping (RoomMusicController.Playback) -> Void) {
        self.channelId = channelId
        self.api = api
        self.serverNow = serverNow
        self.report = report
        timer = Timer.scheduledTimer(withTimeInterval: Self.tickMs / 1000, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick(timer: true) }
        }
    }

    func setState(_ music: RoomMusic) {
        self.music = music
        let shareChanged = music.share != share
        share = music.share
        peakSafe = music.peakSafeGains
        guard let current = music.current else {
            drop(\.current)
            drop(\.next)
            status()
            return
        }
        if self.current?.entry.id != current.entry.id {
            if let old = self.current { before = old.entry }
            if let next, next.entry.id == current.entry.id {
                self.current?.dispose()
                self.current = next
                self.next = nil
                // A preload that couldn't be read as next (a stream past its first seconds waits
                // until its track is up) is read again now that it is.
                if next.unplayable || next.item?.status == .failed {
                    drop(\.current)
                    self.current = load(current.entry)
                }
            } else {
                drop(\.current)
                // A track still waiting for its audio is loaded once it is there.
                if !current.loading { self.current = load(current.entry) }
            }
        } else if self.current == nil, !current.loading {
            self.current = load(current.entry)
        }
        // The next track is loaded once this one is near its end (`preloadMs`): the server holds a
        // preload's requests past its first seconds until it is up, and AVFoundation reads an Ogg
        // file's end for its length.
        if let upcoming = music.queue.first {
            if next != nil, next?.entry.id != upcoming.id { drop(\.next) }
        } else {
            drop(\.next)
        }
        // The room's latest word on the entries playing: a gain comes once a track is measured.
        if let slot = self.current, slot.entry.id == current.entry.id { slot.entry = current.entry }
        if let slot = next, let upcoming = music.queue.first, slot.entry.id == upcoming.id { slot.entry = upcoming }
        applyVolume()
        if shareChanged, wantsLossless, !fellBack {
            reload()
            return
        }
        // A new timeline (a seek, a resume) puts any scheduled start aside.
        self.current?.scheduled = false
        tick()
    }

    func setLossless(_ lossless: Bool) {
        guard lossless != wantsLossless else { return }
        wantsLossless = lossless
        fellBack = false
        reload()
    }

    func setVolume(_ volume: Double) {
        self.volume = volume
        applyVolume()
    }

    func setDeafened(_ deafened: Bool) {
        self.deafened = deafened
        applyVolume()
    }

    func retryLossless() {
        guard fellBack else { return }
        fellBack = false
        reload()
    }

    func dispose() {
        timer?.invalidate()
        timer = nil
        drop(\.current)
        drop(\.next)
    }

    private func applyVolume() {
        let queue = music?.queue ?? []
        for slot in [current, next].compactMap({ $0 }) {
            let isCurrent = slot === current
            let before = isCurrent ? self.before : current?.entry
            let after = isCurrent ? queue.first : (queue.count > 1 ? queue[1] : nil)
            let gain = MusicSync.gainFactor(slot.entry, before: before, after: after, peakSafe: peakSafe)
            // Tests and screenshots make no sound (`-FluxSilent`): the probe hears it all the same.
            // A player's volume stops at 1: a track is turned up as far as the music volume leaves
            // room for (6 dB at the volume it starts at).
            slot.player.volume = deafened || AppConfig.silent ? 0 : Float(min(1, volume * gain))
        }
    }

    private func drop(_ which: ReferenceWritableKeyPath<RoomPlayer, Slot?>) {
        self[keyPath: which]?.dispose()
        self[keyPath: which] = nil
    }

    private func load(_ entry: MusicEntry) -> Slot {
        let slot = Slot(entry: entry)
        Task { await grant(slot) }
        return slot
    }

    private func grant(_ slot: Slot) async {
        let lossless = wantsLossless && !fellBack
        do {
            let grant = try await api.musicStream(channelId: channelId, entryId: slot.entry.id, lossless: lossless, canOpus: Self.canPlayOpus)
            guard !slot.disposed, let url = URL(string: grant.url) else { return }
            slot.grant = grant
            let item = AVPlayerItem(url: url)
            // Pitch kept while the rate nudges a track back into step.
            item.audioTimePitchAlgorithm = .spectral
            watch(slot, item)
            slot.player.replaceCurrentItem(with: item)
                #if DEBUG
            if let probe = RoomProbe.shared { slot.tap = MusicTap(item: item, frequencies: probe.musicTones) }
            #endif
            applyVolume()
            status()
            tick()
        } catch {
            retry(slot, "no stream: \(error.localizedDescription)")
        }
    }

    /// A stream that stopped short is asked for again. (A failed item is found by the tick.)
    private func watch(_ slot: Slot, _ item: AVPlayerItem) {
        slot.observers.append(NotificationCenter.default.addObserver(forName: .AVPlayerItemFailedToPlayToEndTime, object: item, queue: .main) { [weak self, weak slot] note in
            let error = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error
            MainActor.assumeIsolated {
                guard let self, let slot else { return }
                self.failed(slot, error)
            }
        })
    }

    /// A stream that broke is asked for again; one this phone can't open at all (a format
    /// AVFoundation doesn't read) says so instead.
    private func failed(_ slot: Slot, _ error: Error?) {
        let code = (error as NSError?)?.code
        let unreadable: Set<Int> = [AVError.fileFormatNotRecognized.rawValue, AVError.decoderNotFound.rawValue,
                                    AVError.decoderTemporarilyUnavailable.rawValue, -11829, -12847]
        slot.failures += 1
        // A preload is read again when its track is up (setState).
        if slot === next { return }
        if let code, unreadable.contains(code) || (slot.failures >= 2 && slot.since == nil && !slot.ready) {
            slot.unplayable = true
            status()
            return
        }
        retry(slot, "stream failed: \(error?.localizedDescription ?? "?")")
    }

    private func retry(_ slot: Slot, _ why: String) {
        guard !slot.disposed, !slot.retrying, slot.retries < Self.maxRetries, !slot.unplayable else { return }
        let wait = Self.retryMs[min(slot.retries, Self.retryMs.count - 1)]
        slot.retries += 1
        slot.retrying = true
        print("[music] \(slot.entry.title): \(why); again in \(Int(wait)) ms")
        Task { [weak self, weak slot] in
            try? await Task.sleep(for: .milliseconds(Int(wait)))
            guard let self, let slot, !slot.disposed else { return }
            slot.retrying = false
            slot.grant = nil
            slot.scheduled = false
            slot.player.pause()
            await self.grant(slot)
        }
    }

    private func reload() {
        let music = music
        drop(\.current)
        drop(\.next)
        if let music { setState(music) }
    }

    // MARK: Following the room

    private func tick(timer: Bool = false) {
        for slot in [current, next].compactMap({ $0 }) where slot.item?.status == .failed && !slot.retrying && !slot.unplayable {
            failed(slot, slot.item?.error)
        }
        guard let music, let current = music.current, let slot = self.current, !slot.disposed else { return }
        // A start or a seek that hasn't finished in 5 s (the stream stalled under it) starts over.
        if slot.scheduled || slot.seeking, mediaNowMs() - slot.turnAt > 5000 {
            _ = slot.nextTurn()
            slot.scheduled = false
            slot.seeking = false
        }
        let position = MusicSync.roomPosition(current, serverTime: serverNow())
        if next == nil, let upcoming = music.queue.first, let position, Double(current.entry.durationMs) - position < Self.preloadMs {
            next = load(upcoming)
            applyVolume()
        }
        // The next one starts at this one's end: its start is put on the clock ahead of time.
        if let position, let startedAt = current.startedAt, Double(current.entry.durationMs) - position < Self.handoverAheadMs {
            scheduleHandover(at: Double(startedAt) + Double(current.entry.durationMs))
        }
        if let position, position >= Double(current.entry.durationMs) {
            if let upcoming = music.queue.first, let next, next.entry.id == upcoming.id, next.grant != nil, let startedAt = current.startedAt {
                let handover = MusicCurrent(entry: upcoming, startedAt: startedAt + Int64(current.entry.durationMs), pausedAt: nil)
                setState(RoomMusic(current: handover, queue: Array(music.queue.dropFirst()), notice: music.notice, serverTime: music.serverTime,
                                   requests: music.requests, library: music.library, share: music.share, peakSafeGains: music.peakSafeGains))
                return
            }
            slot.player.pause()
            status()
            return
        }
        guard let position else {
            // Paused or loading: still, and at the place it paused.
            if !slot.paused { slot.player.pause() }
            slot.since = nil
            slot.scheduled = false
            if let paused = current.pausedAt, slot.ready, !slot.seeking, abs(slot.currentMs - Double(paused)) > 300 {
                seek(slot, to: Double(paused))
            }
            status()
            return
        }
        guard slot.grant != nil, slot.ready else {
            status()
            return
        }
        if position < 0 {
            waitForStart(slot, startedAt: Double(current.startedAt ?? 0))
            status()
            return
        }
        if slot.paused, !slot.scheduled {
            startAt(slot, position: position)
            return
        }
        if slot.scheduled || slot.seeking { return }
        if timer, check(slot) { return }
        follow(slot, position: position)
        if timer { checkKeepUp(slot, position: position) }
        status()
    }

    /// The host time at which the server's clock reads `serverMs`.
    private func hostTime(serverMs: Double) -> CMTime {
        let delta = (serverMs - serverNow()) / 1000
        return CMTimeAdd(CMClockGetTime(CMClockGetHostTimeClock()), CMTime(seconds: delta, preferredTimescale: 1_000_000_000))
    }

    /// Holds a track at its start until the room's instant, then plays it then, on the host clock.
    private func waitForStart(_ slot: Slot, startedAt: Double) {
        guard !slot.scheduled, slot.ready else { return }
        slot.scheduled = true
        slot.player.pause()
        let turn = slot.nextTurn()
        Task { [weak self] in
            await slot.player.seek(to: .zero, toleranceBefore: .zero, toleranceAfter: .zero)
            guard let self, !slot.disposed, slot.turn == turn else { return }
            slot.player.setRate(1, time: .zero, atHostTime: self.hostTime(serverMs: startedAt))
            slot.restarted("start", at: mediaNowMs() + max(0, startedAt - self.serverNow()))
            slot.scheduled = false
        }
    }

    /// The next track starts the instant this one ends, scheduled ahead on the host clock.
    private func scheduleHandover(at serverMs: Double) {
        guard let next, next.ready, next.paused, !next.scheduled, next.since == nil else { return }
        next.scheduled = true
        let turn = next.nextTurn()
        Task { [weak self] in
            await next.player.seek(to: .zero, toleranceBefore: .zero, toleranceAfter: .zero)
            guard let self, !next.disposed, next.turn == turn else { return }
            next.player.setRate(1, time: .zero, atHostTime: self.hostTime(serverMs: serverMs))
            next.restarted("start", at: mediaNowMs() + max(0, serverMs - self.serverNow()))
            next.scheduled = false
        }
    }

    /// Starts mid-track (a join, a resume, a jump): to where the room will be a lead from now, and
    /// plays from there at that instant.
    private func startAt(_ slot: Slot, position: Double) {
        let lead = seekLeadMs
        let target = position + lead
        let at = serverNow() + lead
        slot.scheduled = true
        slot.seeking = true
        slot.player.pause()
        let turn = slot.nextTurn()
        Task { [weak self] in
            await slot.player.seek(to: CMTime(seconds: target / 1000, preferredTimescale: 1000), toleranceBefore: .zero, toleranceAfter: .zero)
            guard let self, !slot.disposed, slot.turn == turn else { return }
            slot.seeking = false
            slot.scheduled = false
            slot.player.setRate(1, time: .invalid, atHostTime: self.hostTime(serverMs: at))
            slot.restarted("seek", at: mediaNowMs() + max(0, at - self.serverNow()))
        }
    }

    private func seek(_ slot: Slot, to ms: Double) {
        slot.seeking = true
        let turn = slot.nextTurn()
        Task {
            await slot.player.seek(to: CMTime(seconds: ms / 1000, preferredTimescale: 1000), toleranceBefore: .zero, toleranceAfter: .zero)
            if slot.turn == turn { slot.seeking = false }
        }
    }

    /// One check of a playing player: did it move, and is its data still coming? One that stood
    /// still too long is asked for again and plays on from where the room is; true when it was.
    private func check(_ slot: Slot) -> Bool {
        let at = mediaNowMs()
        let position = slot.currentMs
        let loaded = slot.loadedSeconds
        if loaded > slot.loaded + 0.01 { slot.fedAt = at }
        slot.loaded = loaded
        let fed = at - slot.fedAt < Self.fedMs
        if let last = slot.lastPosition {
            let due = (at - slot.lastCheckAt) * Double(slot.player.rate)
            let moved = position - last > due / 2
            if !slot.seeking { slot.checks = Array((slot.checks + [MusicSync.Check(moved: moved, fed: fed)]).suffix(Self.checksKept)) }
            slot.stillSince = moved ? nil : slot.stillSince ?? slot.lastCheckAt
        }
        slot.lastPosition = position
        slot.lastCheckAt = at
        let limit = slot.seeking ? Self.seekLimitMs : fed ? Self.stillFedMs : Self.stillMs
        if let still = slot.stillSince, at - still > limit {
            slot.stillSince = nil
            retry(slot, "it stopped playing")
            return true
        }
        return false
    }

    /// Keeps a playing player on the room's timeline.
    private func follow(_ slot: Slot, position: Double) {
        let drift = slot.currentMs - position
        slot.drifts = Array((slot.drifts + [drift]).suffix(3))
        let settled = MusicSync.median(slot.drifts)
        let at = mediaNowMs()
        if let learning = slot.learning {
            if at - learning.at < Self.settleMs || slot.drifts.count < 3 {
                if at < learning.at { slot.drifts = [] }
                return
            }
            // Behind after a jump: the lead was short; ahead, long.
            if learning.kind == "seek" { seekLeadMs = min(Self.maxLeadMs, max(0, seekLeadMs - settled)) }
            slot.learning = nil
        }
        let fix = MusicSync.correction(driftMs: settled, correcting: slot.correcting)
        if fix.correcting, !slot.correcting { slot.nudging = (settled, at, fix.rate) }
        if !fix.correcting { slot.nudging = nil }
        slot.correcting = fix.correcting
        // A rate change that hasn't closed a third of the gap in a few seconds gets a jump instead.
        let stuck = slot.nudging.map { at - $0.since > Self.nudgePatienceMs && abs(settled) > abs($0.drift) * (2.0 / 3) } ?? false
        if fix.seek || stuck {
            slot.nudging = nil
            startAt(slot, position: position)
            return
        }
        if abs(Double(slot.player.rate) - fix.rate) > 0.0001 { slot.player.rate = Float(fix.rate) }
    }

    private func checkKeepUp(_ slot: Slot, position: Double) {
        guard let grant = slot.grant, grant.quality == "lossless", grant.lossless, Self.canPlayOpus, wantsLossless else { return }
        guard MusicSync.cantKeepUp(slot.checks, perSecond: 1000 / Self.tickMs) else { return }
        print("[music] lossless can't keep up at \(Int(position)) ms: Opus from here")
        fellBack = true
        seekLeadMs = Self.firstLeadMs
        reload()
    }

    private func status() {
        let grant = current?.grant
        let next = RoomMusicController.Playback(
            codec: grant?.codec,
            lossless: grant?.lossless ?? false,
            bitrate: grant?.bitrate,
            reason: grant?.quality == "opus" && wantsLossless ? (grant?.reason ?? (fellBack ? "connection" : nil)) : nil,
            buffering: current.map { !$0.paused && $0.player.timeControlStatus == .waitingToPlayAtSpecifiedRate } ?? false,
            unplayable: current?.unplayable ?? false
        )
        guard next != lastStatus else { return }
        lastStatus = next
        report(next)
    }

    /// For the interop test: what the current player plays, in track ms, and the room's place.
    func probe() -> [String: Any]? {
        guard let slot = current, let music, let current = music.current else { return nil }
        var out: [String: Any] = [
            "entryId": slot.entry.id,
            "mediaMs": slot.currentMs,
            "roomMs": MusicSync.roomPosition(current, serverTime: serverNow()) ?? NSNull(),
            "rate": slot.player.rate,
            "paused": slot.paused,
            "ready": slot.ready,
            "codec": slot.grant?.codec ?? NSNull(),
            "lossless": slot.grant?.lossless ?? false,
            "unplayable": slot.unplayable,
            "volume": slot.player.volume,
        ]
        #if DEBUG
        if let tap = slot.tap { out["heard"] = tap.reading() }
        #endif
        return out
    }
}

/// Media time in ms: what the player's checks are timed by.
func mediaNowMs() -> Double {
    CACurrentMediaTime() * 1000
}
