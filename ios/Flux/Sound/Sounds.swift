import AVFoundation
import FluxChat
import Observation

/// Plays the desktop's interface sounds (FluxKit's `SoundCue`, the same tones src/lib/sounds.ts
/// synthesizes) and people's own join and leave sounds. Through the app's audio session: outside a
/// call that is `.ambient`, so the ring/silent switch silences them and they mix with whatever else
/// plays; in a call, the call's own session, as the desktop's go out with the call's audio.
///
/// With `-FluxSilent` (tests and screenshots) nothing plays: each sound is only written in `log`,
/// which debug builds put on screen for the UI tests to read (`sound-log`).
@MainActor
@Observable
final class Sounds {
    static let shared = Sounds()

    /// What played (or, silent, would have), oldest first: cue names, and `custom-join` /
    /// `custom-leave` for someone's own sound.
    private(set) var log: [String] = []
    @ObservationIgnored private var playing: [AVAudioPlayer] = []
    @ObservationIgnored private var rendered: [SoundCue: Data] = [:]

    private static let rate = 44_100.0

    func play(_ cue: SoundCue) {
        record(cue.rawValue)
        guard !AppConfig.silent else { return }
        let data = rendered[cue] ?? Self.wav(cue.render(rate: Self.rate))
        rendered[cue] = data
        start(data, volume: 1)
    }

    /// Someone joined or left your call (or you did): the two-tone cue, or, when they have a sound
    /// of their own, a beep and then their sound at half volume once the beep is over.
    func presence(_ action: String, sound: URL?) {
        let joined = action == "join"
        guard let sound else { return play(joined ? .join : .leave) }
        play(joined ? .joinBeep : .leaveBeep)
        record(joined ? "custom-join" : "custom-leave")
        guard !AppConfig.silent else { return }
        Task {
            try? await Task.sleep(for: .milliseconds(180))
            guard let (data, response) = try? await URLSession.shared.data(from: sound),
                  (response as? HTTPURLResponse)?.statusCode == 200 else { return }
            start(data, volume: 0.5)
        }
    }

    private func record(_ name: String) {
        log.append(name)
        if log.count > 40 { log.removeFirst(log.count - 40) }
    }

    private func start(_ data: Data, volume: Float) {
        playing.removeAll { !$0.isPlaying }
        guard let player = try? AVAudioPlayer(data: data) else { return }
        player.volume = volume
        player.prepareToPlay()
        player.play()
        playing.append(player)
    }

    /// Mono 16-bit PCM in a WAV container, as AVAudioPlayer reads it.
    static func wav(_ samples: [Float]) -> Data {
        var data = Data()
        func put<T: FixedWidthInteger>(_ value: T) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
        let bytes = UInt32(samples.count * 2)
        data.append(contentsOf: Array("RIFF".utf8)); put(36 + bytes)
        data.append(contentsOf: Array("WAVE".utf8))
        data.append(contentsOf: Array("fmt ".utf8)); put(UInt32(16)); put(UInt16(1)); put(UInt16(1))
        put(UInt32(rate)); put(UInt32(rate * 2)); put(UInt16(2)); put(UInt16(16))
        data.append(contentsOf: Array("data".utf8)); put(bytes)
        for sample in samples { put(Int16(max(-1, min(1, sample)) * Float(Int16.max))) }
        return data
    }
}
