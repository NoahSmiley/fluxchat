#if DEBUG
import AVFoundation
import FluxCall
import Foundation
import LiveKit

/// The voice interop test's view into a call (ios/scripts/voicetest.sh), in debug builds started
/// with `-FluxCallProbe <address>`: the call runs with no audio device at all (LiveKit's manual
/// rendering), so nothing plays and no microphone opens. From the moment a call starts, a steady
/// tone (`-FluxCallTone <hertz>`, 660 by default) goes in where a device microphone would, through
/// the microphone's own mixer, so the source gate holds it as it holds a voice.
///
/// It measures, every 100 ms and for the whole session, the test's tones in: each remote
/// microphone as LiveKit decoded it (before its volume), the mix of all of them as it goes to the
/// speaker (after each one's volume: what would be heard), and what goes to the encoder. Each
/// measurement counts the blocks each tone was in, so the test sees anything that ever played, not
/// only the last moment; and a block of our own tone at the encoder while the gate had been shut
/// for a quarter of a second is counted as a leak. Twice a second it posts what it sees: the
/// call's encryption, its members, the gates, the tracks, the keys the room holds, and the
/// measurements.
@MainActor
final class CallProbe {
    static let frequencies: [Double] = [440, 550, 660, 770, 880, 990]

    private let report: URL
    private let tone: Double
    private weak var controller: CallController?
    private weak var voice: VoiceRoom?
    /// Each remote microphone's meter, by track sid, and whose it is.
    private var meters: [String: (identity: String, meter: ToneMeter)] = [:]
    /// Every remote microphone subscribed this session: identity and sid, in order.
    private var subscriptions: [[String: String]] = []
    /// The speaker's mix, and the encoder's input, for the whole session.
    private let output = ToneMeter(frequencies: CallProbe.frequencies)
    private let gate = SourceGate()
    private let capture: ToneMeter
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
        capture = ToneMeter(frequencies: CallProbe.frequencies, gate: gate, own: tone)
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
        gate.set(open: voice.micSourceOpen)
        voice.onMicSource = { [gate] open in gate.set(open: open) }
        voice.onRemoteAudio = { [weak self] identity, sid, track in
            guard let self else { return }
            let meter = ToneMeter(frequencies: CallProbe.frequencies)
            self.meters[sid] = (identity, meter)
            self.subscriptions.append(["identity": identity, "sid": sid])
            track.add(audioRenderer: meter)
        }
        // The tone is there from the start, as a microphone is: only the gate keeps it back.
        generator?.stop()
        generator = ToneGenerator(frequency: tone)
        // From the first call on, for the rest of the session: the test sees the calls end too.
        if timer == nil {
            timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
                Task { @MainActor in self?.send() }
            }
        }
    }

    /// The microphone is published (kept for the controller's call; the tone runs all call long).
    func microphoneOn() {}

    /// The call ended: its tone stops. The gate is the room's to close, when it does (tone already
    /// queued plays out until then).
    func detach() {
        generator?.stop()
        generator = nil
    }

    private func send() {
        guard let controller else { return }
        let status = controller.encryption
        var heard: [String: Any] = [:]
        var tracks: [[String: Any]] = []
        let held = voice?.trackReport() ?? []
        for (sid, entry) in meters {
            let reading = entry.meter.reading()
            // The newest track of each person stands for them.
            heard[entry.identity] = reading
            var track = held.first { $0["sid"] as? String == sid } ?? ["sid": sid, "identity": entry.identity, "held": false]
            track["reading"] = reading
            tracks.append(track)
        }
        let published = voice?.publishedMicrophone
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
            "tracks": tracks,
            "subscriptions": subscriptions,
            "output": output.reading(),
            "capture": capture.reading(),
            "micSourceOpen": voice?.micSourceOpen ?? false,
            "published": published.map { ["sid": $0.sid, "identity": $0.identity ?? ""] } ?? NSNull(),
            "canSend": status?.canSend ?? false,
            "group": Array(voice?.group ?? []),
            "liveKeys": voice?.keys.liveSlots() ?? [:],
            "trackLog": voice?.trackLog ?? [],
            "playing": (voice?.remote ?? [:]).filter(\.value.playing).map(\.key),
            "speaking": Array(voice?.speaking ?? []),
            "security": [
                "hidden": controller.security.hidden, "duplicated": controller.security.duplicated,
                "otherOwnDevices": controller.security.otherOwnDevices, "formerlyHidden": controller.formerlyHidden,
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

/// The microphone's source gate as the room last set it, for the audio thread.
final class SourceGate: @unchecked Sendable {
    private let lock = NSLock()
    private var open = false
    private var changed = Date()

    func set(open: Bool) {
        lock.withLock {
            guard self.open != open else { return }
            self.open = open
            changed = Date()
        }
    }

    /// Shut, and for at least `seconds` (audio already past the gate has gone through by then).
    func shut(for seconds: TimeInterval) -> Bool {
        lock.withLock { !open && Date().timeIntervalSince(changed) >= seconds }
    }
}

/// A steady sine into the microphone's own path (MixerEngineObserver.capture(micAudio:), the
/// vendored SDK's patch 7), 100 ms at a time; it goes nowhere until LiveKit's engine runs.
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
        AudioManager.shared.mixer.capture(micAudio: buffer)
        ticks += 1
    }

    func stop() {
        timer.cancel()
    }
}

/// What a stream of audio sounds like: its level, and for each test tone how much of that level
/// is the tone (1 for a pure tone at that frequency, 0 for none of it), over the last 100 ms with
/// a Hann window, on the audio thread; and since the session started, how many 100 ms blocks held
/// each tone at all. Given a gate and its own tone (the encoder's input), it also counts the blocks
/// of that tone that got past the gate while it was shut.
final class ToneMeter: NSObject, AudioRenderer, @unchecked Sendable {
    private let frequencies: [Double]
    private let gate: SourceGate?
    private let own: Double?
    private let lock = NSLock()
    private var window: [Float] = []
    private var latest: (rms: Double, tones: [Double], at: Date) = (0, [], .distantPast)
    private var peakRms = 0.0
    private var frames = 0
    private var blocks: [Int] = []
    private var leaks = 0
    private var leakTimes: [String] = []
    /// When audio last came: after a pause (a call's engine stopped), what was left over from
    /// before isn't joined to what comes next.
    private var lastRender = Date.distantPast
    private var layout = ""

    init(frequencies: [Double], gate: SourceGate? = nil, own: Double? = nil) {
        self.frequencies = frequencies
        self.gate = gate
        self.own = own
        blocks = Array(repeating: 0, count: frequencies.count)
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
        let now = Date()
        if now.timeIntervalSince(lastRender) > 0.2 { window.removeAll(keepingCapacity: true) }
        lastRender = now
        window.append(contentsOf: samples)
        let size = Int(rate / 10)
        guard window.count >= size else { return }
        let block = Array(window.suffix(size))
        window.removeAll(keepingCapacity: true)
        latest = Self.measure(block, rate: rate, frequencies: frequencies)
        peakRms = max(peakRms, latest.rms)
        for i in frequencies.indices where latest.rms > 0.003 && latest.tones[i] > 0.3 { blocks[i] += 1 }
        if let gate, let own, let i = frequencies.firstIndex(of: own), latest.rms > 0.005, latest.tones[i] > 0.3,
           gate.shut(for: 0.25) {
            leaks += 1
            leakTimes = Array((leakTimes + [Self.clock.string(from: Date())]).suffix(5))
        }
    }

    /// The latest 100 ms, the blocks each tone was in, and how much has been decoded at all.
    func reading() -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let fresh = Date().timeIntervalSince(latest.at) < 1
        var tones: [String: Double] = [:]
        var counted: [String: Int] = [:]
        for (i, frequency) in frequencies.enumerated() {
            tones[String(Int(frequency))] = fresh && i < latest.tones.count ? latest.tones[i] : 0
            counted[String(Int(frequency))] = blocks[i]
        }
        var out: [String: Any] = ["rms": fresh ? latest.rms : 0, "tones": tones, "blocks": counted, "frames": frames,
                                  "peakRms": peakRms, "format": layout]
        if gate != nil {
            out["leaks"] = leaks
            out["leakTimes"] = leakTimes
        }
        return out
    }

    private static let clock: DateFormatter = {
        let format = DateFormatter()
        format.dateFormat = "HH:mm:ss.SSS"
        return format
    }()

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
