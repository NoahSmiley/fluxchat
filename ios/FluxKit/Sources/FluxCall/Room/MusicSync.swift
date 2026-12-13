import FluxProtocol
import Foundation

/// How a listener's player follows the room's timeline: src/stores/music/sync.ts, rule for rule.
/// Positions are in ms of the track; the server's `startedAt` is when position 0 plays (server
/// time). A player more than `seekMs` off jumps; between `nudgeMs` and that it plays up to 3%
/// faster or slower (pitch kept) until it is back within `settledMs`. Listeners hear each other's
/// voices 135-200 ms late and never each other's music, so tens of milliseconds between players
/// can't be heard.
public enum MusicSync {
    public static let seekMs = 300.0
    public static let nudgeMs = 20.0
    public static let settledMs = 8.0
    public static let maxRateChange = 0.03

    /// Where the room is in the current track at `serverTime`, or nil while paused or loading.
    public static func roomPosition(_ current: MusicCurrent?, serverTime: Double) -> Double? {
        guard let current, !current.loading, let startedAt = current.startedAt else { return nil }
        return serverTime - Double(startedAt)
    }

    /// Where the room is, for the slider: the timeline's place, else where it paused, held to the
    /// track.
    public static func shownPosition(_ current: MusicCurrent?, serverTime: Double) -> Double {
        guard let current else { return 0 }
        let position = roomPosition(current, serverTime: serverTime) ?? current.pausedAt.map(Double.init) ?? 0
        return min(max(0, position), Double(current.entry.durationMs))
    }

    public struct Correction: Equatable, Sendable {
        /// Jump to the room's position.
        public let seek: Bool
        /// The rate to play at until the next check.
        public let rate: Double
        /// Still closing a gap: keep correcting down to `settledMs`.
        public let correcting: Bool
    }

    /// What to do about a player `driftMs` ahead of the room (negative: behind). The rate moves the
    /// gap by a thousandth of itself per ms, so it closes in about a second once small, at most 3%.
    public static func correction(driftMs: Double, correcting: Bool) -> Correction {
        let gap = abs(driftMs)
        if gap > seekMs { return Correction(seek: true, rate: 1, correcting: true) }
        if gap > nudgeMs || (correcting && gap > settledMs) {
            let change = min(gap / 1000, maxRateChange)
            return Correction(seek: false, rate: driftMs > 0 ? 1 - change : 1 + change, correcting: true)
        }
        return Correction(seek: false, rate: 1, correcting: false)
    }

    /// The middle of the last few drift readings, so one late timer doesn't move the player.
    public static func median(_ values: [Double]) -> Double {
        guard !values.isEmpty else { return 0 }
        let sorted = values.sorted()
        let mid = sorted.count / 2
        return sorted.count % 2 == 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
    }

    /// One check of a playing player: whether it moved, and whether its data was still coming.
    public struct Check: Equatable, Sendable {
        public let moved: Bool
        public let fed: Bool

        public init(moved: Bool, fed: Bool) {
            self.moved = moved
            self.fed = fed
        }
    }

    /// Whether this connection is slower than the music: over at least ten seconds of checks, more
    /// than 15% of the time the player stood still while its data kept coming.
    public static func cantKeepUp(_ checks: [Check], perSecond: Double) -> Bool {
        guard Double(checks.count) >= 10 * perSecond else { return false }
        let starved = checks.filter { !$0.moved && $0.fed }.count
        return Double(starved) / Double(checks.count) > 0.15
    }

    /// The most volume matching turns a track up, in dB (the server's limit too).
    public static let maxBoostDb = 12.0

    /// Volume matching's linear gain for a track: its own, or its album's when it plays among its
    /// album's tracks (the one before or after it), as the server sends them, the same for everyone
    /// in the room (src/stores/music/player.ts, `matchDb`). The server's (`peakSafe`) bring every
    /// track to -14 LUFS, turned up only under a true peak of -1 dBTP and 12 dB at most, never so it
    /// clips; an older server's (to -18 LUFS, no peak known) only ever turn a track down.
    public static func gainFactor(_ entry: MusicEntry, before: MusicEntry?, after: MusicEntry?, peakSafe: Bool) -> Double {
        let inAlbum = entry.albumId != nil && (before?.albumId == entry.albumId || after?.albumId == entry.albumId)
        let db = (inAlbum ? entry.albumGain ?? entry.gain : entry.gain) ?? 0
        return pow(10, min(peakSafe ? maxBoostDb : 0, db) / 20)
    }
}

/// The server's clock as this phone reads it (src/stores/music/clock.ts): a room's timeline is in
/// server time, so every listener measures how far its clock is from the server's, a few round trips
/// at a time, keeping the one that took least (its midpoint is the most exact).
public struct MusicClock: Sendable {
    public static let samples = 8
    /// Measured again this often while in a room: clocks wander apart over hours.
    public static let remeasure: TimeInterval = 60

    /// Server time minus this phone's, in ms.
    public private(set) var offsetMs: Double = 0
    public private(set) var measuredAt: Date?
    public private(set) var roundTripMs: Double?

    public init() {}

    /// One sample: the server's time against the midpoint of the round trip.
    public static func offset(sentAt: Double, serverTime: Double, roundTripMs: Double) -> Double {
        serverTime - (sentAt + roundTripMs / 2)
    }

    /// Keeps the sample with the shortest round trip of a measurement.
    public mutating func take(_ samples: [(sentAt: Double, serverTime: Double, roundTripMs: Double)], at now: Date = Date()) {
        guard let best = samples.min(by: { $0.roundTripMs < $1.roundTripMs }) else { return }
        offsetMs = Self.offset(sentAt: best.sentAt, serverTime: best.serverTime, roundTripMs: best.roundTripMs)
        roundTripMs = best.roundTripMs
        measuredAt = now
    }

    public func due(at now: Date = Date()) -> Bool {
        guard let measuredAt else { return true }
        return now.timeIntervalSince(measuredAt) >= Self.remeasure
    }

    /// The server's time now, in ms.
    public func serverNow(_ now: Date = Date()) -> Double {
        now.timeIntervalSince1970 * 1000 + offsetMs
    }
}
