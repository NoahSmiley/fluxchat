import AVFoundation
import Foundation

/// The desktop's interface sounds for streams (src/lib/sounds.ts), tone for tone: synthesized, as
/// the desktop's are, so no files ship for them. A stream starting and ending, and this phone
/// opening and closing someone's stream (docs/STREAMING.md, "Watching"). They play in a call and
/// not while deafened; tests and screenshots (`-FluxSilent`) only note them.
@MainActor
enum RoomCues {
    enum Cue: String {
        case streamStart, streamEnd, watchStart, watchStop

        /// Start (ms after the first), frequency (Hz), length (s), wave and volume of each tone.
        var tones: [Tone] {
            switch self {
            case .streamStart: [Tone(0, 523, 0.10, .sine, 0.12), Tone(100, 659, 0.10, .sine, 0.12), Tone(200, 784, 0.15, .sine, 0.14)]
            case .streamEnd: [Tone(0, 784, 0.10, .sine, 0.11), Tone(100, 659, 0.10, .sine, 0.11), Tone(200, 523, 0.16, .sine, 0.12)]
            case .watchStart: [Tone(0, 659, 0.07, .sine, 0.09), Tone(60, 988, 0.10, .sine, 0.09)]
            case .watchStop: [Tone(0, 988, 0.07, .sine, 0.08), Tone(60, 659, 0.10, .sine, 0.08)]
            }
        }
    }

    struct Tone {
        enum Wave { case sine, triangle, square }
        let at: Double
        let frequency: Double
        let duration: Double
        let wave: Wave
        let volume: Double

        init(_ at: Double, _ frequency: Double, _ duration: Double, _ wave: Wave, _ volume: Double) {
            self.at = at
            self.frequency = frequency
            self.duration = duration
            self.wave = wave
            self.volume = volume
        }
    }

    /// The cues played, newest last, for the interop test.
    private(set) static var played: [String] = []
    private static var players: [AVAudioPlayer] = []
    private static var rendered: [Cue: Data] = [:]

    static func play(_ cue: Cue) {
        played = Array((played + [cue.rawValue]).suffix(20))
        guard !AppConfig.silent else { return }
        let data = rendered[cue] ?? render(cue)
        rendered[cue] = data
        guard let player = try? AVAudioPlayer(data: data) else { return }
        players.removeAll { !$0.isPlaying }
        players.append(player)
        player.play()
    }

    /// The tones as Web Audio plays them: each from its start at its volume, falling exponentially
    /// to a thousandth over its length (`exponentialRampToValueAtTime(0.001)`).
    private static func render(_ cue: Cue) -> Data {
        let rate = 48_000.0
        let tones = cue.tones
        let length = Int(((tones.map { $0.at / 1000 + $0.duration }.max() ?? 0) + 0.02) * rate)
        var samples = [Float](repeating: 0, count: length)
        for tone in tones {
            let start = Int(tone.at / 1000 * rate)
            let count = Int(tone.duration * rate)
            for i in 0..<count where start + i < length {
                let t = Double(i) / rate
                let phase = (t * tone.frequency).truncatingRemainder(dividingBy: 1)
                let wave: Double = switch tone.wave {
                case .sine: sin(2 * .pi * phase)
                case .triangle: 4 * abs(phase - 0.5) - 1
                case .square: phase < 0.5 ? 1 : -1
                }
                let gain = tone.volume * pow(0.001 / tone.volume, t / tone.duration)
                samples[start + i] += Float(wave * gain)
            }
        }
        return wav(samples, rate: Int(rate))
    }

    /// 16-bit mono PCM in a WAV file.
    private static func wav(_ samples: [Float], rate: Int) -> Data {
        var data = Data()
        func append<T: FixedWidthInteger>(_ value: T) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
        let bytes = samples.count * 2
        data.append(contentsOf: Array("RIFF".utf8)); append(UInt32(36 + bytes))
        data.append(contentsOf: Array("WAVEfmt ".utf8)); append(UInt32(16)); append(UInt16(1)); append(UInt16(1))
        append(UInt32(rate)); append(UInt32(rate * 2)); append(UInt16(2)); append(UInt16(16))
        data.append(contentsOf: Array("data".utf8)); append(UInt32(bytes))
        for sample in samples { append(Int16(max(-1, min(1, sample)) * 32_767)) }
        return data
    }
}
