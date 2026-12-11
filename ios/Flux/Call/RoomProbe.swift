#if DEBUG
import AVFoundation
import FluxCall
import Foundation
import LiveKit
import MediaToolbox

/// The room interop test's view of a call's streams, music and soundboard (ios/scripts/voicetest.sh),
/// in debug builds started with `-FluxRoomProbe <address>`. Twice a second it posts what the phone
/// has of them: who it lists as streaming and why it left others out, every screen share
/// publication and whether its gate opened, what the watched stream's frames show (the colour of
/// each quarter of the picture, which the test's pattern paints), what its audio sounds like, what
/// the music player plays against the room's timeline (and what it decodes, measured by a tap on
/// the player, silenced in the tap so nothing plays), and the sounds played for the room.
@MainActor
final class RoomProbe {
    static let shared: RoomProbe? = RoomProbe.fromLaunchArguments()

    private let report: URL
    /// The tones the test's tracks are made of.
    let musicTones: [Double] = [330, 392, 523, 659]
    weak var media: RoomMedia?
    private var timer: Timer?
    /// The tones a stream's audio carries in the test: the native stream's, and the others'.
    private static let streamTones: [Double] = [784, 440]
    private var streamAudio = ToneMeter(frequencies: RoomProbe.streamTones)
    private var streamAudioOf: String?
    private weak var streamTrack: RemoteAudioTrack?
    private let pattern = PatternReader()
    /// Every remote track's audio as it goes to the speaker, after each one's volume: what would
    /// be heard (the call probe's mix, at the screen shares' tones).
    private let mix = ToneMeter(frequencies: RoomProbe.streamTones)
    private var mixing = false

    private static func fromLaunchArguments() -> RoomProbe? {
        guard let address = UserDefaults.standard.string(forKey: "FluxRoomProbe"), let url = URL(string: address) else { return nil }
        return RoomProbe(report: url)
    }

    private init(report: URL) {
        self.report = report
        timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.send() }
        }
    }

    /// The screen room of a new call: its watched stream's frames and audio are read from now on.
    func attach(_ screen: ScreenRoom) {
        if !mixing {
            mixing = true
            AudioManager.shared.add(remoteAudioRenderer: mix)
        }
        screen.onStreamAudio = { [weak self] member, track in
            // Each new subscription: watching a stream again (the stage's, then full screen) brings
            // a new track for the same member.
            guard let self, self.streamTrack !== track else { return }
            self.streamAudioOf = member
            self.streamTrack = track
            let meter = ToneMeter(frequencies: Self.streamTones)
            self.streamAudio = meter
            track.add(audioRenderer: meter)
        }
    }

    private func send() {
        guard let media else { return }
        var body: [String: Any] = ["roomId": media.roomId ?? NSNull(), "viewing": media.viewing ?? NSNull(), "panel": media.panel?.rawValue ?? NSNull(),
                                   "viewerSize": [media.viewerSize.width, media.viewerSize.height]]
        if let screen = media.screen {
            screen.renderer?.onFrame = pattern.read
            var watched: [String: Any] = [:]
            if let w = screen.watched {
                watched = ["member": w.member, "identity": w.identity, "phase": "\(w.phase)", "width": w.width, "height": w.height,
                           "fps": w.fps, "codec": w.codec ?? NSNull(), "audioPlaying": w.audioPlaying, "frames": pattern.frames,
                           "quarters": pattern.quarters()]
            }
            body["screen"] = [
                "connected": screen.connected,
                "sharers": screen.sharers.map { ["member": $0.id, "identity": $0.identity, "audio": $0.hasAudio] },
                "refused": Array(screen.refused),
                "unreadable": Array(screen.unreadable),
                "publications": screen.probeReport(),
                "watched": watched.isEmpty ? NSNull() : watched,
                "audio": streamAudioOf.map { ["member": $0, "heard": streamAudio.reading()] } ?? NSNull(),
                "mix": mix.reading(),
                "volume": screen.streamVolume,
            ] as [String: Any]
        } else {
            pattern.clear()
        }
        let music = media.music
        var room: [String: Any] = [:]
        if let state = music.room {
            room = [
                "current": state.current.map { current -> Any in
                    ["entryId": current.entry.id, "title": current.entry.title, "startedAt": current.startedAt.map { $0 as Any } ?? NSNull(),
                     "pausedAt": current.pausedAt.map { $0 as Any } ?? NSNull(), "loading": current.loading] as [String: Any]
                } ?? NSNull(),
                "queue": state.queue.map { ["entryId": $0.id, "title": $0.title, "addedBy": $0.addedBy] },
            ]
        }
        body["music"] = [
            "channelId": music.channelId ?? NSNull(),
            "room": room.isEmpty ? NSNull() : room,
            "player": music.currentPlayer?.probe() ?? NSNull(),
            "clockOffsetMs": music.clock.offsetMs,
            "trace": music.trace,
            "roundTripMs": music.clock.roundTripMs ?? NSNull(),
            "serverNow": music.serverNow,
            "error": music.error.map { $0 as Any } ?? NSNull(),
            "playback": ["codec": music.playback.codec.map { $0 as Any } ?? NSNull(), "lossless": music.playback.lossless,
                         "unplayable": music.playback.unplayable] as [String: Any],
        ] as [String: Any]
        body["cues"] = RoomCues.played
        body["sounds"] = [
            "count": media.sounds.sounds.count,
            "heard": media.sounds.heardLog,
        ] as [String: Any]
        guard let data = try? JSONSerialization.data(withJSONObject: body) else { return }
        var request = URLRequest(url: report, timeoutInterval: 2)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = data
        URLSession.shared.dataTask(with: request).resume()
    }
}

/// What the watched stream's frames show: the colour at the middle of each quarter of the picture
/// (top left, top right, bottom left, bottom right), read from a frame a few times a second.
final class PatternReader: @unchecked Sendable {
    private let lock = NSLock()
    private var colours: [[Int]] = []
    private(set) var frames = 0
    private var lastRead = Date.distantPast

    var read: (VideoFrame) -> Void {
        { [weak self] frame in self?.take(frame) }
    }

    func clear() {
        lock.withLock {
            colours = []
            frames = 0
        }
    }

    func quarters() -> [[Int]] {
        lock.withLock { colours }
    }

    private func take(_ frame: VideoFrame) {
        let due: Bool = lock.withLock {
            frames += 1
            guard Date().timeIntervalSince(lastRead) > 0.25 else { return false }
            lastRead = Date()
            return true
        }
        guard due, let buffer = frame.toCVPixelBuffer() else { return }
        let read = Self.quarters(buffer)
        lock.withLock { colours = read }
    }

    /// RGB at each quarter's middle, from NV12 (BT.601, as WebRTC's decoders give it) or BGRA.
    static func quarters(_ buffer: CVPixelBuffer) -> [[Int]] {
        CVPixelBufferLockBaseAddress(buffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        let width = CVPixelBufferGetWidth(buffer)
        let height = CVPixelBufferGetHeight(buffer)
        let points = [(width / 4, height / 4), (3 * width / 4, height / 4), (width / 4, 3 * height / 4), (3 * width / 4, 3 * height / 4)]
        let format = CVPixelBufferGetPixelFormatType(buffer)
        if format == kCVPixelFormatType_32BGRA, let base = CVPixelBufferGetBaseAddress(buffer) {
            let row = CVPixelBufferGetBytesPerRow(buffer)
            let bytes = base.assumingMemoryBound(to: UInt8.self)
            return points.map { x, y in
                let p = bytes + y * row + x * 4
                return [Int(p[2]), Int(p[1]), Int(p[0])]
            }
        }
        guard CVPixelBufferGetPlaneCount(buffer) >= 2,
              let yBase = CVPixelBufferGetBaseAddressOfPlane(buffer, 0),
              let cBase = CVPixelBufferGetBaseAddressOfPlane(buffer, 1) else { return [] }
        let full = format == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
        let yRow = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0)
        let cRow = CVPixelBufferGetBytesPerRowOfPlane(buffer, 1)
        let yBytes = yBase.assumingMemoryBound(to: UInt8.self)
        let cBytes = cBase.assumingMemoryBound(to: UInt8.self)
        return points.map { x, y in
            let luma = Double(yBytes[y * yRow + x])
            let c = cBytes + (y / 2) * cRow + (x / 2) * 2
            let cb = Double(c[0]) - 128
            let cr = Double(c[1]) - 128
            let l = full ? luma : (luma - 16) * 255 / 219
            let k = full ? 1.0 : 255.0 / 224
            let r = l + 1.402 * cr * k
            let g = l - 0.344136 * cb * k - 0.714136 * cr * k
            let b = l + 1.772 * cb * k
            return [r, g, b].map { Int(min(max($0, 0), 255).rounded()) }
        }
    }
}

/// What the music player decodes, read by a tap on its item: each test tone's share of the level,
/// over the last 100 ms. The tap also silences what it reads, so nothing reaches the speakers
/// whatever the player's volume.
final class MusicTap: @unchecked Sendable {
    private let frequencies: [Double]
    private let lock = NSLock()
    private var window: [Float] = []
    private var rate = 44_100.0
    private var latest: (rms: Double, tones: [Double], at: Date) = (0, [], .distantPast)
    private var frames = 0

    init(item: AVPlayerItem, frequencies: [Double]) {
        self.frequencies = frequencies
        Task { await install(on: item) }
    }

    @MainActor private func install(on item: AVPlayerItem) async {
        guard let track = try? await item.asset.loadTracks(withMediaType: .audio).first,
              let tap = Self.makeTap(for: self) else { return }
        let parameters = AVMutableAudioMixInputParameters(track: track)
        parameters.audioTapProcessor = tap
        let mix = AVMutableAudioMix()
        mix.inputParameters = [parameters]
        item.audioMix = mix
    }

    /// The tap's callbacks run on the player's audio threads: made here, outside any actor.
    private nonisolated static func makeTap(for reader: MusicTap) -> MTAudioProcessingTap? {
        var callbacks = MTAudioProcessingTapCallbacks(
            version: kMTAudioProcessingTapCallbacksVersion_0,
            clientInfo: UnsafeMutableRawPointer(Unmanaged.passRetained(reader).toOpaque()),
            init: { _, clientInfo, storage in storage.pointee = clientInfo },
            finalize: { tap in Unmanaged<MusicTap>.fromOpaque(MTAudioProcessingTapGetStorage(tap)).release() },
            prepare: { tap, _, format in
                Unmanaged<MusicTap>.fromOpaque(MTAudioProcessingTapGetStorage(tap)).takeUnretainedValue().prepare(format.pointee)
            },
            unprepare: nil,
            process: { tap, frames, _, buffers, framesOut, flagsOut in
                guard MTAudioProcessingTapGetSourceAudio(tap, frames, buffers, flagsOut, nil, framesOut) == noErr else { return }
                Unmanaged<MusicTap>.fromOpaque(MTAudioProcessingTapGetStorage(tap)).takeUnretainedValue().process(buffers, frames: Int(framesOut.pointee))
            }
        )
        var tap: MTAudioProcessingTap?
        guard MTAudioProcessingTapCreate(kCFAllocatorDefault, &callbacks, kMTAudioProcessingTapCreationFlag_PreEffects, &tap) == noErr else { return nil }
        return tap
    }

    fileprivate nonisolated func prepare(_ format: AudioStreamBasicDescription) {
        lock.withLock { rate = format.mSampleRate }
    }

    fileprivate nonisolated func process(_ buffers: UnsafeMutablePointer<AudioBufferList>, frames count: Int) {
        let list = UnsafeMutableAudioBufferListPointer(buffers)
        guard let first = list.first, let data = first.mData else { return }
        // Float32, the first channel (non-interleaved, as a tap is given audio).
        let samples = data.assumingMemoryBound(to: Float.self)
        let stride = Int(first.mNumberChannels)
        lock.lock()
        frames += count
        for i in 0..<count { window.append(samples[i * max(stride, 1)]) }
        let size = Int(rate / 10)
        if window.count >= size {
            let block = Array(window.suffix(size))
            window.removeAll(keepingCapacity: true)
            latest = Self.measure(block, rate: rate, frequencies: frequencies)
        }
        lock.unlock()
        // Silent: what was read goes no further.
        for buffer in list {
            if let data = buffer.mData { memset(data, 0, Int(buffer.mDataByteSize)) }
        }
    }

    func reading() -> [String: Any] {
        lock.withLock {
            let fresh = Date().timeIntervalSince(latest.at) < 1
            var tones: [String: Double] = [:]
            for (frequency, share) in zip(frequencies, latest.tones) { tones[String(Int(frequency))] = fresh ? share : 0 }
            return ["rms": fresh ? latest.rms : 0, "tones": tones, "frames": frames]
        }
    }

    /// Goertzel at each frequency over a Hann-windowed block, as ToneMeter measures.
    private static func measure(_ block: [Float], rate: Double, frequencies: [Double]) -> (Double, [Double], Date) {
        let n = block.count
        var energy = 0.0
        for sample in block { energy += Double(sample) * Double(sample) }
        let rms = (energy / Double(n)).squareRoot()
        let tones = frequencies.map { frequency -> Double in
            let coefficient = 2 * cos(2 * Double.pi * frequency / rate)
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
            return rms > 1e-4 ? min(amplitude / (rms * 2.0.squareRoot()), 1.5) : 0
        }
        return (rms, tones, Date())
    }
}
#endif
