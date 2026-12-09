import AVFoundation
import FluxCall
import Foundation
import LiveKit

/// Frame keys for the voice room (docs/E2EE.md, "Frame keys"): the 32 bytes the call's MLS group
/// exports for each participant, handed to LiveKit as raw key material for that participant's
/// identity, at ring index `epoch mod 16`. LiveKit derives the AES-GCM key from them with PBKDF2
/// (SHA-256, 100,000 rounds, salt `LKFrameEncryptionKey`, 128 bits): the same as the desktop's
/// native engine (crates/flux-voice/src/e2ee.rs) and its webview (src/lib/e2ee/livekit-keys.ts).
///
/// The sender encrypts with the provider's current key index, which installing a key never moves
/// (per-participant keys): our own key for a new epoch goes in, and is sent with, only at
/// `e2ee_execute`. Before our first key LiveKit has none to send with and drops every frame.
/// `stopSending` replaces the key we send with by random bytes; `retireKeys` does the same for
/// keys nobody in the group may use any more (every index of someone who left, a member's older
/// than the epoch before).
///
/// Every key change runs on one serial queue, in the order asked: each is a PBKDF2 run (off the
/// main thread), and a retirement must never land after a later key for the same person.
final class VoiceRoomKeys: FrameKeySink, @unchecked Sendable {
    let provider: BaseKeyProvider
    private let selfId: String
    private let queue = DispatchQueue(label: "me.athion.flux.call-keys")
    private let lock = NSLock()
    /// The latest key per remote participant, to install again (re-arm) while their frames fail.
    private var latest: [String: (index: Int32, key: Data)] = [:]
    /// The index we send with, once we have a key.
    private var ownIndex: Int32?

    /// Frames of a participant that may fail to decrypt before libwebrtc reports DecryptionFailed
    /// and stops trying their keys until one is installed again: livekit-client's default and the
    /// desktop's native engine's. The room re-arms a failing participant once a second
    /// (`rearm`), as the desktop does, so a sender who moves to a key we have is heard again, and a
    /// wrong key is reported as one.
    static let failureTolerance: Int32 = 10

    init(selfId: String) {
        self.selfId = selfId
        provider = BaseKeyProvider(options: KeyProviderOptions(
            sharedKey: false,
            // LiveKit's defaults, as the desktop's: the PBKDF2 salt and AES-128.
            ratchetSalt: Data(defaultRatchetSalt.utf8),
            // Keys come from the group, never from ratcheting: a frame that doesn't decrypt is
            // dropped, not a reason to derive a different key.
            ratchetWindowSize: 0,
            failureTolerance: Self.failureTolerance,
            keyRingSize: Int32(frameKeyRingSize),
            keyDerivationAlgorithm: .pbkdf2,
            keySize: .bits128
        ))
    }

    func setRemoteKey(_ purpose: FramePurpose, identity: String, index: Int32, key: Data) async {
        // The phone joins only the voice room; screen keys are the desktop's.
        guard purpose == .voice else { return }
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            queue.async { [self] in
                provider.setKey(keyData: key, participantId: identity, index: index)
                lock.withLock { latest[identity] = (index, key) }
                done.resume()
            }
        }
    }

    func setOwnKey(_ purpose: FramePurpose, index: Int32, key: Data) {
        guard purpose == .voice else { return }
        queue.async { [self] in
            provider.setKey(keyData: key, participantId: selfId, index: index)
            provider.setCurrentKeyIndex(index)
            lock.withLock { ownIndex = index }
        }
    }

    func retireKeys(identity: String, indices: [Int32]) {
        queue.async { [self] in
            lock.withLock {
                if let latest = latest[identity], indices.contains(latest.index) { self.latest[identity] = nil }
            }
            for index in indices {
                provider.setKey(keyData: Self.random(), participantId: identity, index: index)
            }
        }
    }

    func stopSending() {
        queue.async { [self] in
            guard let index = lock.withLock({ ownIndex }) else { return }
            provider.setKey(keyData: Self.random(), participantId: selfId, index: index)
        }
    }

    /// Installs `identity`'s latest key again, so libwebrtc tries their keys once more.
    func rearm(_ identity: String) {
        queue.async { [self] in
            guard let (index, key) = lock.withLock({ latest[identity] }) else { return }
            provider.setKey(keyData: key, participantId: identity, index: index)
        }
    }

    private static func random() -> Data {
        var bytes = Data(count: 32)
        bytes.withUnsafeMutableBytes { _ = SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!) }
        return bytes
    }
}

/// The voice room of one call (`<channelId>` on the self-hosted LiveKit): our microphone, and the
/// others' microphones, each encrypted with its sender's key. Built on the vendored, patched SDK
/// (third_party/client-sdk-swift/README.md), and holding two gates of its own whatever the SDK or
/// the server does:
///
/// - **The microphone's source** (the engine's mic and app mixers, before the encoder) is silent
///   unless the current publication of it is marked encrypted, its encryptor has reported in, and
///   the call's encryption says we send with a key of the group (`MicSourceGate`). It closes the
///   moment a full reconnect starts (LiveKit republishes the microphone on its own) and on every
///   publish and unpublish, until the new publication is checked.
/// - **Each remote microphone** plays at volume 0, where the SDK starts every one, until a frame of
///   it has decrypted with the call's keys and its sender is in the call's group
///   (`PlaybackPolicy`). One LiveKit marks unencrypted, or that isn't ours to hear, is stopped and
///   let go.
///
/// Who is talking comes from the decrypted audio of the people in the group, not from the
/// server's list of speakers.
@MainActor
final class VoiceRoom: NSObject {
    /// What the call shows of someone else in it.
    struct Remote: Equatable {
        /// Their microphone is published, encrypted and not muted.
        var micLive = false
        /// Their microphone is published without encryption: not played.
        var unencrypted = false
        /// Frames from them haven't decrypted with the keys this phone has for a while.
        var unreadable = false
        /// Their own deafen (participant metadata `{"deafened": true}`).
        var deafened = false
        /// Heard now: decrypted, in the group, not deafened.
        var playing = false
    }

    let keys: VoiceRoomKeys
    let room: Room
    private let selfId: String
    private(set) var speaking: Set<String> = []
    private(set) var remote: [String: Remote] = [:]
    /// Our microphone's publication is marked encrypted (nil before it's published).
    private(set) var localEncrypted: Bool?
    /// What LiveKit's encryptor last said of our microphone.
    private(set) var localE2EEState: E2EEState?
    /// The microphone reaches the encoder.
    private(set) var micSourceOpen = false

    /// Who holds the call's keys now, other than us (the controller sets it at every epoch).
    var group: Set<String> = [] {
        didSet { if group != oldValue { refresh() } }
    }
    /// The call's encryption says we send with a key of the group.
    var canSend = false {
        didSet { if canSend != oldValue { applyMicSource() } }
    }
    /// Silences everyone.
    var deafened = false {
        didSet { if deafened != oldValue { refresh() } }
    }

    var onChange: (() -> Void)?
    var onDisconnected: ((LiveKitError?) -> Void)?
    /// Each remote microphone as it is subscribed (the test probe listens to them).
    var onRemoteAudio: ((String, RemoteAudioTrack) -> Void)?

    /// Remote microphones by track sid.
    private var tracks: [String: (identity: String, publication: RemoteTrackPublication, track: RemoteAudioTrack)] = [:]
    /// The volume last given each track.
    private var volumes: [String: Double] = [:]
    /// Tracks a frame of which has decrypted.
    private var decrypted: Set<String> = []
    /// When each participant's frames started failing to decrypt.
    private var failingSince: [String: Date] = [:]
    /// Our publications whose encryptor has reported a state.
    private var encryptorReported: Set<String> = []
    private var subscribing: Set<String> = []
    private var meters: [String: LevelMeter] = [:]
    private let localMeter = LevelMeter()
    private var ticker: Timer?
    private var ticks = 0

    init(selfId: String) {
        self.selfId = selfId
        keys = VoiceRoomKeys(selfId: selfId)
        room = Room(
            connectOptions: ConnectOptions(autoSubscribe: false),
            roomOptions: RoomOptions(
                defaultAudioPublishOptions: Self.publishOptions(bitrate: nil),
                adaptiveStream: false,
                dynacast: false,
                encryptionOptions: EncryptionOptions(keyProvider: keys.provider, encryptionType: .gcm),
                // One peer connection each way, as the desktop: in single-connection mode LiveKit
                // writes stereo=1 into the microphone's Opus line.
                singlePeerConnection: false
            )
        )
        super.init()
        room.add(delegate: self)
        // Nothing reaches the encoder until the microphone's publication is checked.
        applyMicSource()
        AudioManager.shared.add(localAudioRenderer: localMeter)
        ticker = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.tick() }
        }
    }

    /// Plain Opus, never RED: with audio/red listed, a sender that asks for RED but sends Opus
    /// reaches browsers as RED, which they decode to silence (docs/ARCHITECTURE.md, "Media").
    static func publishOptions(bitrate: Int?) -> AudioPublishOptions {
        AudioPublishOptions(encoding: bitrate.map { AudioEncoding(maxBitrate: $0) }, dtx: true, red: false)
    }

    func connect(url: String, token: String) async throws {
        try await room.connect(url: url, token: token)
        refresh()
    }

    /// Sends the microphone, or holds it back (muted: LiveKit stops sending and tells the others).
    /// The first time it publishes; whether the server took it as encrypted decides the source
    /// gate (and says so here).
    func setMicrophone(enabled: Bool, bitrate: Int) async throws {
        let publication = try await room.localParticipant.setMicrophone(enabled: enabled, publishOptions: Self.publishOptions(bitrate: bitrate))
        applyMicSource()
        guard enabled, let publication else { return }
        localEncrypted = publication.encryptionType == .gcm
        if publication.encryptionType != .gcm { throw CallFailure.unencryptedMicrophone }
    }

    func disconnect() async {
        ticker?.invalidate()
        ticker = nil
        AudioManager.shared.remove(localAudioRenderer: localMeter)
        room.remove(delegate: self)
        micSourceOpen = false
        Self.setSource(open: false)
        for entry in tracks.values { entry.track.volume = 0 }
        await room.disconnect()
    }

    // MARK: The microphone's source

    /// The current publication of our microphone, as the gate reads it.
    private var currentMicrophone: MicSourceGate.Publication? {
        guard let publication = room.localParticipant.localAudioTracks.first(where: { $0.source == .microphone }) else { return nil }
        return MicSourceGate.Publication(sid: publication.sid.stringValue, markedEncrypted: publication.encryptionType == .gcm)
    }

    private func applyMicSource() {
        let current = currentMicrophone
        if let current { localEncrypted = current.markedEncrypted }
        let open = MicSourceGate.isOpen(current: current, encryptorReported: encryptorReported, canSend: canSend)
        guard open != micSourceOpen else { return }
        micSourceOpen = open
        Self.setSource(open: open)
        onChange?()
    }

    /// The microphone (and, in the tests, the app audio standing in for it) as it enters the
    /// engine, before the encoder.
    private static func setSource(open: Bool) {
        let mixer = AudioManager.shared.mixer
        mixer.micVolume = open ? 1 : 0
        mixer.appVolume = open ? 1 : 0
    }

    // MARK: Remote microphones

    /// Reads who is here and what they send: subscribes to every encrypted microphone, stops and
    /// lets go of any other, and plays each one only as `PlaybackPolicy` allows.
    fileprivate func refresh() {
        var next: [String: Remote] = [:]
        for participant in room.remoteParticipants.values {
            guard let identity = participant.identity?.stringValue, !Self.isWatcher(identity) else { continue }
            var entry = Remote()
            entry.deafened = Self.isDeafened(participant.metadata)
            for case let publication as RemoteTrackPublication in participant.audioTracks where publication.source == .microphone {
                let sid = publication.sid.stringValue
                if publication.encryptionType != .gcm {
                    entry.unencrypted = true
                    if publication.isSubscribed { letGo(publication, sid: sid) }
                    continue
                }
                entry.micLive = entry.micLive || !publication.isMuted
                if !publication.isSubscribed, !subscribing.contains(sid) {
                    subscribing.insert(sid)
                    Task { [weak self] in
                        try? await publication.set(subscribed: true)
                        self?.subscribing.remove(sid)
                    }
                }
            }
            next[identity] = entry
        }
        // Volumes, track by track: only what the policy allows plays.
        for (sid, entry) in tracks {
            let allowed = PlaybackPolicy.mayPlay(identity: entry.identity, markedEncrypted: entry.publication.encryptionType == .gcm,
                                                 decrypted: decrypted.contains(sid), group: group, deafened: deafened)
            setVolume(allowed ? 1 : 0, sid: sid, track: entry.track)
            if allowed { next[entry.identity, default: Remote()].playing = true }
        }
        let now = Date()
        for (identity, since) in failingSince where now.timeIntervalSince(since) > 2 && group.contains(identity) {
            next[identity, default: Remote()].unreadable = true
        }
        if next != remote { remote = next }
        onChange?()
    }

    private func setVolume(_ volume: Double, sid: String, track: RemoteAudioTrack) {
        guard volumes[sid] != volume else { return }
        volumes[sid] = volume
        track.volume = volume
    }

    /// A track that isn't ours to hear: silent and stopped before it's unsubscribed, as letting go
    /// of it only drops the SDK's reference while libwebrtc would go on playing it.
    private func letGo(_ publication: RemoteTrackPublication, sid: String) {
        let track = publication.track as? RemoteAudioTrack ?? tracks[sid]?.track
        track?.volume = 0
        tracks[sid] = nil
        volumes[sid] = nil
        decrypted.remove(sid)
        Task {
            try? await track?.stop()
            try? await publication.set(subscribed: false)
        }
    }

    fileprivate func subscribed(_ identity: String, _ publication: RemoteTrackPublication, _ track: RemoteAudioTrack) {
        let sid = publication.sid.stringValue
        // Silent from the start (the SDK starts it at 0; this is said again here), until it decrypts.
        track.volume = 0
        volumes[sid] = 0
        decrypted.remove(sid)
        tracks[sid] = (identity, publication, track)
        let meter = meters[identity] ?? LevelMeter()
        meters[identity] = meter
        track.add(audioRenderer: meter)
        onRemoteAudio?(identity, track)
        refresh()
    }

    fileprivate func unsubscribed(_ publication: RemoteTrackPublication) {
        let sid = publication.sid.stringValue
        tracks[sid] = nil
        volumes[sid] = nil
        decrypted.remove(sid)
        refresh()
    }

    fileprivate func encryption(_ publication: TrackPublication, identity: String, local: Bool, _ state: E2EEState) {
        let sid = publication.sid.stringValue
        if local {
            localE2EEState = state
            encryptorReported.insert(sid)
            applyMicSource()
            return
        }
        switch state {
        case .ok:
            decrypted.insert(sid)
            failingSince[identity] = nil
        case .decryption_failed, .missing_key, .internal_error:
            if failingSince[identity] == nil { failingSince[identity] = Date() }
        default:
            break
        }
        refresh()
    }

    /// Four times a second: who is talking, from the decrypted audio of those heard; once a second,
    /// failing senders re-armed.
    private func tick() {
        ticks += 1
        var talking = Set(remote.filter(\.value.playing).keys.filter { meters[$0]?.isTalking == true })
        if micSourceOpen, localMeter.isTalking { talking.insert(selfId) }
        if talking != speaking {
            speaking = talking
            onChange?()
        }
        if ticks % 4 == 0 {
            for identity in failingSince.keys where group.contains(identity) { keys.rearm(identity) }
            if failingSince.values.contains(where: { Date().timeIntervalSince($0) > 2 }) { refresh() }
        }
    }

    fileprivate func localPublicationsChanged() {
        applyMicSource()
        onChange?()
    }

    fileprivate func reconnecting(full: Bool) {
        // LiveKit is about to unpublish and republish the microphone: nothing reaches the encoder
        // until the new publication's encryptor has reported in.
        if full { encryptorReported.removeAll() }
        applyMicSource()
    }

    /// Viewers and stream publishers (`<userId>-viewer`, `<userId>-stream`) belong in the screen
    /// room; one in the voice room isn't a person in the call.
    private static func isWatcher(_ identity: String) -> Bool {
        identity.hasSuffix("-viewer") || identity.hasSuffix("-stream")
    }

    private static func isDeafened(_ metadata: String?) -> Bool {
        guard let data = metadata?.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
        return object["deafened"] as? Bool ?? false
    }

    /// Silences everyone (and says so, as the desktop does, in our metadata).
    func announceDeafen(_ deafened: Bool) async {
        let metadata = deafened ? #"{"deafened":true}"# : #"{"deafened":false}"#
        try? await room.localParticipant.set(metadata: metadata)
    }
}

/// How loud audio has been lately, from the buffers LiveKit hands a renderer (a remote track's
/// decoded and decrypted audio, or our microphone as it goes to the encoder).
final class LevelMeter: NSObject, AudioRenderer, @unchecked Sendable {
    private let lock = NSLock()
    private var lastLoud = Date.distantPast
    /// RMS above which audio counts as someone talking (about -36 dBFS).
    static let threshold: Float = 0.016

    func render(pcmBuffer: AVAudioPCMBuffer) {
        let count = Int(pcmBuffer.frameLength)
        guard count > 0 else { return }
        let stride = pcmBuffer.format.isInterleaved ? Int(pcmBuffer.format.channelCount) : 1
        var energy: Float = 0
        if let float = pcmBuffer.floatChannelData?[0] {
            for i in 0..<count { energy += float[i * stride] * float[i * stride] }
        } else if let int16 = pcmBuffer.int16ChannelData?[0] {
            for i in 0..<count {
                let sample = Float(int16[i * stride]) / 32_768
                energy += sample * sample
            }
        }
        if (energy / Float(count)).squareRoot() > Self.threshold {
            lock.withLock { lastLoud = Date() }
        }
    }

    /// Loud within the last 300 ms.
    var isTalking: Bool {
        lock.withLock { Date().timeIntervalSince(lastLoud) < 0.3 }
    }
}

enum CallFailure: LocalizedError {
    case unencryptedMicrophone

    var errorDescription: String? {
        switch self {
        case .unencryptedMicrophone: "The server didn't take an encrypted microphone, so you can't be heard."
        }
    }
}

extension VoiceRoom: RoomDelegate {
    nonisolated func room(_ room: Room, participantDidConnect participant: RemoteParticipant) {
        Task { @MainActor in self.refresh() }
    }

    nonisolated func room(_ room: Room, participantDidDisconnect participant: RemoteParticipant) {
        Task { @MainActor in self.refresh() }
    }

    nonisolated func room(_ room: Room, participant: RemoteParticipant, didPublishTrack publication: RemoteTrackPublication) {
        Task { @MainActor in self.refresh() }
    }

    nonisolated func room(_ room: Room, participant: RemoteParticipant, didUnpublishTrack publication: RemoteTrackPublication) {
        Task { @MainActor in self.unsubscribed(publication) }
    }

    nonisolated func room(_ room: Room, participant: RemoteParticipant, didSubscribeTrack publication: RemoteTrackPublication) {
        guard let identity = participant.identity?.stringValue else { return }
        guard let track = publication.track as? RemoteAudioTrack else { return }
        // Before anything else, on whatever thread LiveKit calls from: not a sound until checked.
        track.volume = 0
        Task { @MainActor in self.subscribed(identity, publication, track) }
    }

    nonisolated func room(_ room: Room, participant: RemoteParticipant, didUnsubscribeTrack publication: RemoteTrackPublication) {
        Task { @MainActor in self.unsubscribed(publication) }
    }

    nonisolated func room(_ room: Room, participant: LocalParticipant, didPublishTrack publication: LocalTrackPublication) {
        Task { @MainActor in self.localPublicationsChanged() }
    }

    nonisolated func room(_ room: Room, participant: LocalParticipant, didUnpublishTrack publication: LocalTrackPublication) {
        Task { @MainActor in self.localPublicationsChanged() }
    }

    nonisolated func room(_ room: Room, didStartReconnectWithMode reconnectMode: ReconnectMode) {
        let full = reconnectMode == .full
        Task { @MainActor in self.reconnecting(full: full) }
    }

    nonisolated func room(_ room: Room, didCompleteReconnectWithMode reconnectMode: ReconnectMode) {
        Task { @MainActor in self.localPublicationsChanged() }
    }

    nonisolated func room(_ room: Room, participant: Participant, trackPublication: TrackPublication, didUpdateIsMuted isMuted: Bool) {
        Task { @MainActor in self.refresh() }
    }

    nonisolated func room(_ room: Room, participant: Participant, didUpdateMetadata metadata: String?) {
        Task { @MainActor in self.refresh() }
    }

    nonisolated func room(_ room: Room, trackPublication: TrackPublication, didUpdateE2EEState state: E2EEState) {
        let local = trackPublication is LocalTrackPublication
        let sid = trackPublication.sid
        let owner: Participant? = local ? room.localParticipant : room.remoteParticipants.values.first { $0.trackPublications[sid] != nil }
        guard let identity = owner?.identity?.stringValue else { return }
        Task { @MainActor in self.encryption(trackPublication, identity: identity, local: local, state) }
    }

    nonisolated func room(_ room: Room, didDisconnectWithError error: LiveKitError?) {
        Task { @MainActor in self.onDisconnected?(error) }
    }
}
