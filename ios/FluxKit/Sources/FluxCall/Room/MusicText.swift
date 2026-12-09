import FluxProtocol
import Foundation

/// What the room's music says about itself, in the desktop's words (src/components/music/format.ts).
public enum MusicText {
    /// Who is behind the track playing, in order: who queued it ("added by maya", or "played by
    /// maya" when the one who added it also started it), who started it if someone else did (a
    /// skip), then its last pause or resume ("paused by tim"). `me` reads as "you". Compact keeps
    /// the first and the last, for the call's strip. A pause Flux made names nobody.
    public static func credits(_ current: MusicCurrent, me: String?, compact: Bool = false,
                               name: (MusicBy) -> String = { $0.username }) -> [String] {
        let entry = current.entry
        func called(_ who: MusicBy) -> String { who.userId == me ? "you" : name(who) }
        let adder = MusicBy(userId: entry.addedBy, username: entry.addedByName)
        var parts: [String]
        if let started = current.startedBy, started.userId == entry.addedBy {
            parts = ["played by \(called(adder))"]
        } else {
            parts = ["added by \(called(adder))"]
            if let started = current.startedBy { parts.append("started by \(called(started))") }
        }
        if let toggled = current.toggled, let by = toggled.by {
            parts.append("\(toggled.paused ? "paused" : "resumed") by \(called(by))")
        }
        if compact, parts.count > 2 { return [parts[0], parts[parts.count - 1]] }
        return parts
    }

    /// "Added by maya · paused by tim": parts as one line, the first letter capital.
    public static func sentence(_ parts: [String]) -> String {
        let line = parts.joined(separator: " · ")
        return line.prefix(1).uppercased() + line.dropFirst()
    }

    /// "3:07".
    public static func time(_ ms: Double) -> String {
        let s = max(0, Int(ms / 1000))
        return "\(s / 60):" + String(format: "%02d", s % 60)
    }

    /// "FLAC · 24-bit · 96 kHz", "MP3 · 320 kbps": what the original file is.
    public static func fileQuality(_ quality: AudioQuality?) -> String? {
        guard let quality, let codec = quality.codec?.uppercased() else { return nil }
        if quality.lossless {
            var parts = [codec]
            if let depth = quality.bitDepth { parts.append("\(depth)-bit") }
            if let rate = quality.sampleRate {
                let khz = Double(rate) / 1000
                parts.append(khz == khz.rounded() ? "\(Int(khz)) kHz" : String(format: "%.1f kHz", khz))
            }
            return parts.joined(separator: " · ")
        }
        return quality.bitrate.map { "\(codec) · \($0 / 1000) kbps" } ?? codec
    }

    /// What plays, quietly: "Lossless", "Opus 256", or a lossy original's "MP3 320".
    public static func streamLabel(codec: String?, lossless: Bool, bitrate: Int?) -> String? {
        guard let codec else { return nil }
        if lossless { return "Lossless" }
        let kbps = bitrate.map { " \(Int((Double($0) / 1000).rounded()))" } ?? ""
        return codec == "opus" ? "Opus\(kbps)" : "\(codec.uppercased())\(kbps)"
    }

    /// Why a listener who chose lossless hears Opus, in a few words.
    public static func opusReason(_ reason: String?) -> String? {
        switch reason {
        case "budget": "upload full"
        case "share": "screen share on"
        case "connection": "your connection"
        default: nil
        }
    }
}
