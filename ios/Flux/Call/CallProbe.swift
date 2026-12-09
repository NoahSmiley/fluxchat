#if DEBUG
import AVFoundation
import FluxCall
import Foundation
import LiveKit

/// The voice interop test's view into a call (ios/scripts/voicetest.sh), in debug builds started
/// with `-FluxCallProbe <address>`: the call runs with no audio device at all (LiveKit's manual
/// rendering), so nothing plays and no microphone opens. What it sends is a steady tone
/// (`-FluxCallTone <hertz>`, 660 by default). It measures three things for the tones the test's
/// members send: each remote microphone as LiveKit decoded it (before its volume), the mix of all
/// of them as it goes to the speaker (after each one's volume: what would be heard), and what goes
/// to the encoder (after the microphone's source gate). Twice a second it posts what it sees to the
/// address: the call's encryption, its members and fingerprints, the call code, the gates, and the
/// three measurements.
@MainActor
final class CallProbe {
    private let report: URL
    private let tone: Double
    private weak var controller: CallController?
    private weak var voice: VoiceRoom?
    private var meters: [String: ToneMeter] = [:]
    /// The speaker's mix, and the encoder's input, for the whole session.
    private let output = ToneMeter(frequencies: [440, 550, 660, 770, 880])
    private let capture = ToneMeter(frequencies: [440, 550, 660, 770, 880])
    private var tapped = false
    private var generator: ToneGenerator?
    private var timer: Timer?

    static func fromLaunchArguments() -> CallProbe? {
        let defaults = UserDefaults.standard
        guard let address = defaults.string(forKey: "FluxCallProbe"), let url = URL(string: address) else { return nil }
        let tone = defaults.double(forKey: "FluxCallTone")
        return CallProbe(report: url, tone: tone > 0 ? tone : 660)
    }

    private init(report: URL, tone: Double) {
        self.report = report
        self.tone = tone
    }

    func attach(_ voice: VoiceRoom, controller: CallController) {
        self.voice = voice
        self.controller = controller
        if !tapped {
            tapped = true
            AudioManager.shared.add(remoteAudioRenderer: output)
            AudioManager.shared.add(localAudioRenderer: capture)
        }
        meters = [:]
        voice.onRemoteAudio = { [weak self] identity, track in
            guard let self else { return }
            let meter = self.meters[identity] ?? ToneMeter(frequencies: [440, 550, 660, 770, 880])
            self.meters[identity] = meter
            track.add(audioRenderer: meter)
        }
        // From the first call on, for the rest of the session: the test sees the calls end too.
        if timer == nil {
            timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
                Task { @MainActor in self?.send() }
            }
        }
    }

    /// The microphone is published: the tone goes in where a voice would.
    func microphoneOn() {
        guard generator == nil else { return }
        generator = ToneGenerator(frequency: tone)
    }

    /// The call ended: its tone stops and what it heard goes.
    func detach() {
        generator?.stop()
        generator = nil
        meters = [:]
    }

    private func send() {
        guard let controller else { return }
        let status = controller.encryption
        var heard: [String: Any] = [:]
        for (identity, meter) in meters { heard[identity] = meter.reading() }
        let body: [String: Any] = [
            "phase": "\(controller.phase)",
            "roomId": controller.roomId ?? NSNull(),
            "muted": controller.isMuted,
            "deafened": controller.isDeafened,
            "e2ee": status?.state.rawValue ?? NSNull(),
            "epoch": status?.epoch.map { Int($0) } ?? NSNull(),
            "callCode": status?.callCode ?? NSNull(),
            "roster": status?.roster.map { ["userId": $0.userId, "fingerprint": $0.fingerprint] } ?? [],
            "heard": heard,
            "output": output.reading(),
            "capture": capture.reading(),
            "micSourceOpen": voice?.micSourceOpen ?? false,
            "canSend": status?.canSend ?? false,
            "group": Array(voice?.group ?? []),
            "playing": (voice?.remote ?? [:]).filter(\.value.playing).map(\.key),
            "speaking": Array(voice?.speaking ?? []),
            "security": [
                "hidden": controller.security.hidden, "duplicated": controller.security.duplicated,
                "otherOwnDevices": controller.security.otherOwnDevices,
            ],
            "unreadable": controller.unreadableHolders,
            "newKeys": controller.newDeviceKeys.map(\.userId),
            "unheard": Array(controller.unheard),
            "faces": controller.faces.map { ["id": $0.id, "talking": $0.talking, "muted": $0.muted, "deafened": $0.deafened] },
            "localEncrypted": voice?.localEncrypted ?? NSNull(),
            "localE2EE": voice?.localE2EEState.map { "\($0.rawValue)" } ?? NSNull(),
            "localLevel": voice?.room.localParticipant.audioLevel ?? 0,
            "engineRunning": AudioManager.shared.isEngineRunning,
            "manualRendering": AudioManager.shared.isManualRenderingMode,
            "toneTicks": generator?.ticks ?? 0,
            "problem": controller.problem ?? NSNull(),
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: body) else { return }
        var request = URLRequest(url: report, timeoutInterval: 2)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = data
        URLSession.shared.dataTask(with: request).resume()
    }
}

/// A steady sine into LiveKit's capture path, 100 ms at a time.
private final class ToneGenerator: @unchecked Sendable {
    private let queue = DispatchQueue(label: "me.athion.flux.call-probe-tone")
    private let timer: DispatchSourceTimer
    private let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!
    private let step: Double
    private var phase = 0.0
    private(set) var ticks = 0

    init(frequency: Double) {
        step = 2 * .pi * frequency / 48_000
        timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now(), repeating: .milliseconds(100), leeway: .milliseconds(5))
        timer.setEventHandler { [weak self] in self?.tick() }
        timer.resume()
    }

    private func tick() {
        let frames: AVAudioFrameCount = 4_800
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames), let samples = buffer.floatChannelData?[0] else { return }
        buffer.frameLength = frames
        for i in 0..<Int(frames) {
            samples[i] = Float(0.3 * sin(phase))
            phase += step
        }
        phase = phase.truncatingRemainder(dividingBy: 2 * .pi)
        AudioManager.shared.mixer.capture(appAudio: buffer)
        ticks += 1
    }

    func stop() {
        timer.cancel()
    }
}

/// What one remote microphone sounds like after LiveKit decoded (and decrypted) it: its level, and
/// for each test tone, how much of that level is the tone (1 for a pure tone at that frequency, 0
/// for none of it). Measured over the last 100 ms with a Hann window, on the audio thread.
final class ToneMeter: NSObject, AudioRenderer, @unchecked Sendable {
    private let frequencies: [Double]
    private let lock = NSLock()
    private var window: [Float] = []
    private var latest: (rms: Double, tones: [Double], at: Date) = (0, [], .distantPast)
    private var peakRms = 0.0
    private var frames = 0
    private var layout = ""

    init(frequencies: [Double]) {
        self.frequencies = frequencies
    }

    func render(pcmBuffer: AVAudioPCMBuffer) {
        let count = Int(pcmBuffer.frameLength)
        let format = pcmBuffer.format
        let rate = format.sampleRate
        // The first channel, whatever the layout: interleaved channels sit side by side.
        let stride = format.isInterleaved ? Int(format.channelCount) : 1
        var samples = [Float](repeating: 0, count: count)
        if let float = pcmBuffer.floatChannelData?[0] {
            for i in 0..<count { samples[i] = float[i * stride] }
        } else if let int16 = pcmBuffer.int16ChannelData?[0] {
            for i in 0..<count { samples[i] = Float(int16[i * stride]) / 32_768 }
        } else {
            return
        }
        lock.lock()
        defer { lock.unlock() }
        layout = "\(Int(rate)) Hz, \(format.channelCount) ch, \(format.isInterleaved ? "interleaved" : "planar"), \(format.commonFormat.rawValue)"
        frames += count
        window.append(contentsOf: samples)
        let size = Int(rate / 10)
        guard window.count >= size else { return }
        let block = Array(window.suffix(size))
        window.removeAll(keepingCapacity: true)
        latest = Self.measure(block, rate: rate, frequencies: frequencies)
        peakRms = max(peakRms, latest.rms)
    }

    /// The latest 100 ms, and how much has been decoded at all.
    func reading() -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let fresh = Date().timeIntervalSince(latest.at) < 1
        var tones: [String: Double] = [:]
        for (frequency, share) in zip(frequencies, latest.tones) { tones[String(Int(frequency))] = fresh ? share : 0 }
        return ["rms": fresh ? latest.rms : 0, "tones": tones, "frames": frames, "peakRms": peakRms, "format": layout]
    }

    private static func measure(_ block: [Float], rate: Double, frequencies: [Double]) -> (Double, [Double], Date) {
        let n = block.count
        var energy = 0.0
        for sample in block { energy += Double(sample) * Double(sample) }
        let rms = (energy / Double(n)).squareRoot()
        let tones = frequencies.map { frequency -> Double in
            // Goertzel at `frequency` over the Hann-windowed block: the tone's amplitude.
            let omega = 2 * Double.pi * frequency / rate
            let coefficient = 2 * cos(omega)
            var s1 = 0.0
            var s2 = 0.0
            for i in 0..<n {
                let hann = 0.5 - 0.5 * cos(2 * Double.pi * Double(i) / Double(n - 1))
                let s = Double(block[i]) * hann + coefficient * s1 - s2
                s2 = s1
                s1 = s
            }
            let power = s1 * s1 + s2 * s2 - coefficient * s1 * s2
            let amplitude = 4 * max(power, 0).squareRoot() / Double(n)
            // A pure tone's RMS is its amplitude over root 2.
            return rms > 1e-4 ? min(amplitude / (rms * 2.0.squareRoot()), 1.5) : 0
        }
        return (rms, tones, Date())
    }
}
#endif
