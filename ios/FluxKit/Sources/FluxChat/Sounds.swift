import Foundation
import FluxProtocol

/// The interface sounds, as the desktop makes them (src/lib/sounds.ts, src/lib/notifications.ts):
/// short tones synthesized on the spot rather than files, so the phone renders the very same
/// tones. Someone joining or leaving with a sound of their own gets a beep, then their sound.
public enum SoundCue: String, CaseIterable, Sendable {
    /// You, or someone in your call, joined (or left) without a sound of their own: two tones.
    case join, leave
    /// The beep before someone's own sound.
    case joinBeep, leaveBeep
    case mute, unmute, deafen, undeafen
    /// You locked or unlocked a room.
    case lock, unlock
    /// A message that notifies you, in a channel you're not looking at.
    case message

    public enum Wave: Sendable { case sine, triangle, square }

    /// One tone: when it starts (ms after the first), its pitch (Hz), length (s), wave and volume.
    /// Its volume falls exponentially to nothing over its length, as the desktop's does.
    public struct Tone: Equatable, Sendable {
        public let at: Double
        public let frequency: Double
        public let duration: Double
        public let wave: Wave
        public let volume: Double
    }

    private static func tone(_ at: Double, _ frequency: Double, _ duration: Double, _ wave: Wave, _ volume: Double) -> Tone {
        Tone(at: at, frequency: frequency, duration: duration, wave: wave, volume: volume)
    }

    /// The desktop's tones for each cue (the message chime has its own envelope: `render`).
    public var tones: [Tone] {
        switch self {
        case .join: [Self.tone(0, 440, 0.12, .sine, 0.12), Self.tone(80, 587, 0.15, .sine, 0.12)]
        case .leave: [Self.tone(0, 587, 0.12, .sine, 0.10), Self.tone(80, 392, 0.18, .sine, 0.10)]
        case .joinBeep: [Self.tone(0, 520, 0.12, .sine, 0.12)]
        case .leaveBeep: [Self.tone(0, 400, 0.14, .sine, 0.10)]
        case .mute: [Self.tone(0, 300, 0.08, .triangle, 0.08)]
        case .unmute: [Self.tone(0, 500, 0.08, .triangle, 0.08)]
        case .deafen: [Self.tone(0, 250, 0.06, .triangle, 0.06), Self.tone(70, 250, 0.06, .triangle, 0.06)]
        case .undeafen: [Self.tone(0, 400, 0.06, .triangle, 0.06), Self.tone(70, 400, 0.06, .triangle, 0.06)]
        case .lock: [Self.tone(0, 800, 0.06, .square, 0.06), Self.tone(60, 600, 0.10, .triangle, 0.08)]
        case .unlock: [Self.tone(0, 500, 0.06, .triangle, 0.06), Self.tone(60, 700, 0.10, .sine, 0.08)]
        // 800 Hz then 1000 Hz under one gain (notifications.ts).
        case .message: [Self.tone(0, 800, 0.08, .sine, 0.08), Self.tone(80, 1000, 0.04, .sine, 0.08)]
        }
    }

    /// The cue as mono samples at `rate`, mixed as Web Audio mixes the desktop's tones.
    public func render(rate: Double = 44_100) -> [Float] {
        let tones = self.tones
        let end = tones.map { $0.at / 1000 + $0.duration }.max() ?? 0
        var samples = [Float](repeating: 0, count: Int((end + (self == .message ? 0.04 : 0)) * rate) + 1)
        for tone in tones {
            let start = Int(tone.at / 1000 * rate)
            let count = Int(tone.duration * rate)
            for i in 0..<count where start + i < samples.count {
                let t = Double(i) / rate
                let cycle = (tone.frequency * t).truncatingRemainder(dividingBy: 1)
                let wave: Double
                switch tone.wave {
                case .sine: wave = sin(2 * .pi * cycle)
                case .triangle: wave = cycle < 0.25 ? 4 * cycle : cycle < 0.75 ? 2 - 4 * cycle : 4 * cycle - 4
                case .square: wave = cycle < 0.5 ? 1 : -1
                }
                let gain: Double
                if self == .message {
                    // A flat 0.08 until 0.1 s, then a straight fall to nothing at 0.15 s.
                    let clock = tone.at / 1000 + t
                    gain = clock < 0.1 ? tone.volume : max(0, tone.volume * (0.15 - clock) / 0.05)
                } else {
                    // exponentialRampToValueAtTime(0.001, duration).
                    gain = tone.volume * pow(0.001 / tone.volume, t / tone.duration)
                }
                samples[start + i] += Float(wave * gain)
            }
        }
        return samples
    }
}

extension ChatStore {
    /// Whether a message chimes, as the desktop's `shouldNotifyChannel` (and, in a thread,
    /// `shouldNotifyThread`) decide: not your own, not in do not disturb, not in a muted channel or
    /// category, not where nothing notifies; then everything where all messages notify, else only
    /// what mentions you, @everyone or @here. A thread's message chimes when it mentions you.
    /// Whether you're looking at its channel is the app's to say.
    public func chimes(for message: Message) -> Bool {
        guard message.senderId != me.id, myStatus != "dnd" else { return false }
        let thread = threads[message.channelId]
        guard let channel = channel(thread?.parentChannelId ?? message.channelId) else { return false }
        if notificationSettings.isMuted(channel: channel.id, category: channel.parentId) { return false }
        let level = notificationSettings.level(channel: channel.id, category: channel.parentId)
        if level == "none" { return false }
        let mentioned = Mentions.mentions(message.content, members[me.id]?.username ?? me.username)
        if thread != nil { return mentioned }
        return level == "all" || mentioned
    }
}
