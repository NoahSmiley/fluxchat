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
/// `stopSending` replaces the key we send with by random bytes; `retain` does the same for every
/// key it installed that nobody in the group may use any more (CallE2EE's rules), so a former
/// member's frames, or frames forged under an old epoch's keys, don't decrypt here.
///
/// Every key change runs on one serial queue, in the order asked: each is a PBKDF2 run (off the
/// main thread), and a retirement must never land after a later key for the same person. Only
/// slots that hold a real key are overwritten, so someone leaving costs one or two runs, not 16.
///
/// What stays in memory: the latest key of each member (to re-arm them) until it is retired, when
/// it is zeroed; LiveKit and libwebrtc keep their own copies of a key until its slot is
/// overwritten, and free them without zeroing.
final class VoiceRoomKeys: FrameKeySink, @unchecked Sendable {
    let provider: BaseKeyProvider
    private let selfId: String
    private let queue = DispatchQueue(label: "me.athion.flux.call-keys")
    private let lock = NSLock()
    /// The latest key per remote participant, to install again (re-arm) while their frames fail.
    private var latest: [String: (index: Int32, key: Data)] = [:]
    /// Ring slots holding a real key, per remote participant. On `queue`.
    private var installed: [String: Set<Int32>] = [:]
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
            // No frame passes undecrypted: libwebrtc forwards a frame that ends with these bytes
            // (or the trailer a server names, which the SDK no longer takes) as it is, so a
            // server could put cleartext on a member's track (third_party/client-sdk-swift, patch 6).
            uncryptedMagicBytes: Data(),
            failureTolerance: Self.failureTolerance,
            keyRingSize: Int32(frameKeyRingSize),
            // A cryptor that isn't ready drops what it gets instead of passing it through.
            discardFrameWhenCryptorNotReady: true,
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
                installed[identity, default: []].insert(index)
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

    func retain(indices: Set<Int32>, members: Set<String>) {
        queue.async { [self] in
            for (identity, slots) in installed {
                let gone = members.contains(identity) ? slots.subtracting(indices) : slots
                guard !gone.isEmpty else { continue }
                for index in gone.sorted() {
                    provider.setKey(keyData: Self.random(), participantId: identity, index: index)
                }
                let left = slots.subtracting(gone)
                installed[identity] = left.isEmpty ? nil : left
                lock.withLock {
                    if let entry = latest[identity], gone.contains(entry.index) {
                        var key = latest.removeValue(forKey: identity)!.key
                        key.wipe()
                    }
                }
            }
        }
    }

    /// The slots holding a real key now, per participant (for the test probe).
    func liveSlots() -> [String: [Int32]] {
        queue.sync { installed.mapValues { $0.sorted() } }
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
    /// How loud each person plays, 0 to 2 by user id (the stage's volume); 1 for anyone not here.
    /// Only ever on top of what the policy lets play: a track it holds silent stays at 0.
    var personVolumes: [String: Double] = [:]

    func setPersonVolume(_ volume: Double, for identity: String) {
        guard personVolumes[identity] != volume else { return }
        personVolumes[identity] = volume
        refresh()
    }

    var onChange: (() -> Void)?
    var onDisconnected: ((LiveKitError?) -> Void)?
    /// The room was given up for something LiveKit didn't end (CallFailure).
    var onFailed: ((CallFailure) -> Void)?
    /// Each remote microphone as it is subscribed, with its identity and sid (the test probe
    /// listens to them).
    var onRemoteAudio: ((String, String, RemoteAudioTrack) -> Void)?
    /// The microphone's source gate, each time it opens or closes (the test probe).
    var onMicSource: ((Bool) -> Void)?

    /// Remote microphones by track sid.
    private var tracks: [String: (identity: String, publication: RemoteTrackPublication, track: RemoteAudioTrack)] = [:]
    /// The volume last given each track.
    private var volumes: [String: Double] = [:]
    /// Publications a frame of which has decrypted, by the publication itself, not its sid: a
    /// reconnect may bring a new track under an old sid, and what the old one's decryptor said
    /// must not count for it.
    private var decrypted: [ObjectIdentifier: RemoteTrackPublication] = [:]
    /// What each remote publication's decryptor last said (the test probe).
    private var decryptorStates: [ObjectIdentifier: E2EEState] = [:]
    /// What happened to remote microphones lately, newest last (the test probe).
    private(set) var trackLog: [String] = []
    /// When each participant's frames started failing to decrypt (who is re-armed).
    private var failingSince: [String: Date] = [:]
    /// Since when each participant's frames have failed with their microphone live (not muted):
    /// what counts as their audio not decrypting. When someone mutes (deafens, lets go of push to
    /// talk, or a moderator mutes them), LiveKit's SFU sends a second of Opus silence of its own on
    /// their track, in clear, which never decrypts here (no frame skips decryption), and nothing
    /// of theirs after it until they speak again: the desktop's engine counts the same way
    /// (crates/flux-voice, `e2ee::UNREADABLE_AFTER`).
    private var failingLiveSince: [String: Date] = [:]
    /// Our publications whose encryptor has reported a state, by the publication itself.
    private var encryptorReported: [ObjectIdentifier: LocalTrackPublication] = [:]
    private var subscribing: Set<String> = []
    /// One per remote microphone, by track sid: only one that plays counts as its sender talking.
    private var meters: [String: LevelMeter] = [:]
    private let localMeter = LevelMeter()
    private var ticker: Timer?
    private var ticks = 0
    /// When each failing participant was last re-armed. A re-arm is a PBKDF2 run under the key
    /// provider's lock, so they are spread out: one a second, each at most every `rearmEvery`.
    private var rearmedAt: [String: Date] = [:]
    private static let rearmEvery: TimeInterval = 3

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
        // Nothing reaches the encoder until the microphone's publication is checked. The mixer is
        // the app's for good, so a call starts by taking it and closing it, whatever came before.
        Self.owner = self
        micSourceOpen = false
        setSource(open: false)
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
        // LiveKit's identity is the server's word (its token). Under someone else's, our sender
        // would encrypt with their key, which we hold as one of theirs: never as anyone but us.
        if !identityIsOurs {
            // Left for this reason, not dropped: the SDK's disconnect isn't passed on.
            room.remove(delegate: self)
            await room.disconnect()
            throw CallFailure.wrongIdentity
        }
        refresh()
    }

    /// LiveKit knows us by our user id.
    private var identityIsOurs: Bool {
        room.localParticipant.identity?.stringValue == selfId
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
        setSource(open: false)
        onMicSource?(false)
        for entry in tracks.values { entry.track.volume = 0 }
        await room.disconnect()
    }

    // MARK: The microphone's source

    /// The current publication of our microphone, as the gate reads it.
    private var currentMicrophone: (gate: MicSourceGate.Publication, publication: LocalTrackPublication)? {
        guard let publication = room.localParticipant.localAudioTracks.first(where: { $0.source == .microphone }) as? LocalTrackPublication
        else { return nil }
        return (MicSourceGate.Publication(sid: publication.sid.stringValue, markedEncrypted: publication.encryptionType == .gcm,
                                          identity: room.localParticipant.identity?.stringValue), publication)
    }

    private func applyMicSource() {
        let current = currentMicrophone
        if let current { localEncrypted = current.gate.markedEncrypted }
        // Only this publication's own encryptor counts, whatever sid an earlier one had.
        let reported: Set<String> = current.map { encryptorReported[ObjectIdentifier($0.publication)] != nil ? [$0.gate.sid] : [] } ?? []
        let open = MicSourceGate.isOpen(current: current?.gate, selfId: selfId, encryptorReported: reported, canSend: canSend)
        guard open != micSourceOpen else { return }
        micSourceOpen = open
        setSource(open: open)
        onMicSource?(open)
        onChange?()
    }

    /// The room the engine's mixer belongs to: the newest. One still disconnecting can't open or
    /// close the microphone of the call after it.
    private static weak var owner: VoiceRoom?

    /// The microphone (and the app's audio, which nothing in a call uses) as it enters the engine,
    /// before the encoder, if the mixer is this room's.
    private func setSource(open: Bool) {
        guard Self.owner === self else { return }
        let mixer = AudioManager.shared.mixer
        mixer.micVolume = open ? 1 : 0
        mixer.appVolume = open ? 1 : 0
    }

    // MARK: Remote microphones

    /// Reads who is here and what they send: subscribes to every encrypted microphone, stops and
    /// lets go of any other, and plays each one only as `PlaybackPolicy` allows.
    fileprivate func refresh() {
        var next: [String: Remote] = [:]
        var untracked: [(String, RemoteTrackPublication, RemoteAudioTrack)] = []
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
                // Subscribed, and not held here (the SDK's events for a track that came back under
                // its old sid arrived the other way round): taken up now.
                if publication.isSubscribed, let track = publication.track as? RemoteAudioTrack, tracks[sid]?.track !== track {
                    untracked.append((identity, publication, track))
                }
                if !publication.isSubscribed, !subscribing.contains(sid) {
                    note("asked for \(sid) \(ObjectIdentifier(publication).hashValue % 10000) track \(publication.track != nil)")
                    subscribing.insert(sid)
                    Task { [weak self] in
                        // After a full reconnect too: the SDK asks again for a subscription it
                        // prefers but has no track for (third_party/client-sdk-swift, patch 8).
                        try? await publication.set(subscribed: true)
                        self?.subscribing.remove(sid)
                    }
                }
            }
            next[identity] = entry
        }
        for (identity, publication, track) in untracked {
            note("took up \(identity.prefix(8)) \(publication.sid.stringValue)")
            return subscribed(identity, publication, track)
        }
        // Volumes, track by track: only what the policy allows plays.
        for (sid, entry) in tracks {
            let allowed = PlaybackPolicy.mayPlay(identity: entry.identity, markedEncrypted: entry.publication.encryptionType == .gcm,
                                                 decrypted: decrypted[ObjectIdentifier(entry.publication)] != nil, group: group,
                                                 deafened: deafened)
            setVolume(allowed ? personVolumes[entry.identity] ?? 1 : 0, sid: sid, track: entry.track)
            if allowed { next[entry.identity, default: Remote()].playing = true }
        }
        let now = Date()
        let failingLive = Set(tracks.values.filter { !$0.publication.isMuted && failingSince[$0.identity] != nil }.map { $0.identity })
        failingLiveSince = failingLiveSince.filter { failingLive.contains($0.key) }
        for identity in failingLive where failingLiveSince[identity] == nil { failingLiveSince[identity] = now }
        for (identity, since) in failingLiveSince where now.timeIntervalSince(since) > 2 && group.contains(identity) {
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
        if tracks[sid]?.publication === publication {
            if let track { dropMeter(sid, track) }
            tracks[sid] = nil
            volumes[sid] = nil
        }
        forget(publication)
        note("let go of \(sid)")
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
        // Starts undecrypted: its decryptor is attached after this, and reports from then on.
        forget(publication)
        if let old = tracks[sid]?.track { dropMeter(sid, old) }
        note("subscribed \(identity.prefix(8)) \(sid) \(ObjectIdentifier(publication).hashValue % 10000)")
        tracks[sid] = (identity, publication, track)
        let meter = LevelMeter()
        meters[sid] = meter
        track.add(audioRenderer: meter)
        onRemoteAudio?(identity, sid, track)
        refresh()
    }

    fileprivate func unsubscribed(_ publication: RemoteTrackPublication) {
        let sid = publication.sid.stringValue
        let held = tracks[sid]?.publication === publication
        note("unsubscribed \(sid) \(ObjectIdentifier(publication).hashValue % 10000) held \(held) subscribed \(publication.isSubscribed)")
        // An old track going after a new one came under its sid (a reconnect) leaves the new one.
        if tracks[sid]?.publication === publication {
            if let track = tracks[sid]?.track { dropMeter(sid, track) }
            tracks[sid] = nil
            volumes[sid] = nil
        }
        forget(publication)
        refresh()
    }

    private func note(_ text: String) {
        let stamp = Date().formatted(.dateTime.hour(.twoDigits(amPM: .omitted)).minute().second().secondFraction(.fractional(3)))
        trackLog = Array((trackLog + ["\(stamp) \(text)"]).suffix(30))
    }

    private func forget(_ publication: RemoteTrackPublication) {
        decrypted[ObjectIdentifier(publication)] = nil
        decryptorStates[ObjectIdentifier(publication)] = nil
    }

    private func dropMeter(_ sid: String, _ track: RemoteAudioTrack) {
        guard let meter = meters.removeValue(forKey: sid) else { return }
        track.remove(audioRenderer: meter)
    }

    fileprivate func encryption(_ publication: TrackPublication, identity: String, local: Bool, _ state: E2EEState) {
        if local {
            localE2EEState = state
            if let local = publication as? LocalTrackPublication { encryptorReported[ObjectIdentifier(local)] = local }
            applyMicSource()
            return
        }
        guard let remote = publication as? RemoteTrackPublication else { return }
        decryptorStates[ObjectIdentifier(remote)] = state
        switch state {
        case .ok:
            decrypted[ObjectIdentifier(remote)] = remote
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
        var talking: Set<String> = []
        for (sid, entry) in tracks where volumes[sid] == 1 && meters[sid]?.isTalking == true { talking.insert(entry.identity) }
        if micSourceOpen, localMeter.isTalking { talking.insert(selfId) }
        if talking != speaking {
            speaking = talking
            onChange?()
        }
        if ticks % 4 == 0 {
            let now = Date()
            let due = failingSince.keys.filter { group.contains($0) && now.timeIntervalSince(rearmedAt[$0] ?? .distantPast) >= Self.rearmEvery }
            if let next = due.min(by: { (rearmedAt[$0] ?? .distantPast) < (rearmedAt[$1] ?? .distantPast) }) {
                rearmedAt[next] = now
                keys.rearm(next)
            }
            rearmedAt = rearmedAt.filter { failingSince[$0.key] != nil }
            if failingLiveSince.values.contains(where: { now.timeIntervalSince($0) > 2 }) { refresh() }
        }
    }

    fileprivate func localPublicationsChanged(unpublished: LocalTrackPublication? = nil) {
        if let unpublished { encryptorReported[ObjectIdentifier(unpublished)] = nil }
        applyMicSource()
        onChange?()
    }

    /// After any reconnect: still ourselves to LiveKit, or the call is given up.
    fileprivate func reconnected() {
        note("reconnected, \(room.remoteParticipants.count) others, " + room.remoteParticipants.values.map { participant in
            "\(participant.identity?.stringValue.prefix(8) ?? "?"): " + participant.audioTracks.map { p in
                "\(p.sid.stringValue) sub \(p.isSubscribed) track \((p as? RemoteTrackPublication)?.track != nil)"
            }.joined(separator: ",")
        }.joined(separator: "; "))
        guard identityIsOurs else {
            micSourceOpen = false
            setSource(open: false)
            onMicSource?(false)
            onFailed?(.wrongIdentity)
            return
        }
        localPublicationsChanged()
        // The others' microphones may be new publications now, of which the SDK says nothing
        // else: subscribed to as they are.
        refresh()
    }

    fileprivate func reconnecting(full: Bool) {
        note("reconnecting \(full ? "in full" : "quickly")")
        // LiveKit is about to unpublish and republish the microphone: nothing reaches the encoder
        // until the new publication's encryptor has reported in.
        if full { encryptorReported.removeAll() }
        applyMicSource()
    }

    /// Each remote microphone as the room holds it (the test probe): marked encrypted, decrypted
    /// yet, its volume, its decryptor's last state.
    func trackReport() -> [[String: Any]] {
        tracks.map { sid, entry in
            ["sid": sid, "identity": entry.identity, "marked": entry.publication.encryptionType == .gcm,
             "decrypted": decrypted[ObjectIdentifier(entry.publication)] != nil, "volume": volumes[sid] ?? 0,
             "decryptor": decryptorStates[ObjectIdentifier(entry.publication)]?.toString() ?? ""]
        }
    }

    /// Our microphone's publication, if any, and the identity it went out under.
    var publishedMicrophone: (sid: String, identity: String?)? {
        guard let publication = room.localParticipant.localAudioTracks.first(where: { $0.source == .microphone }) else { return nil }
        return (publication.sid.stringValue, room.localParticipant.identity?.stringValue)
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
    /// LiveKit knows this phone by someone else's id (the server's token said so).
    case wrongIdentity

    var errorDescription: String? {
        switch self {
        case .unencryptedMicrophone: "The server didn't take an encrypted microphone, so you can't be heard."
        case .wrongIdentity: "The server put you in the call as someone else, so you left it."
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
        Task { @MainActor in self.localPublicationsChanged(unpublished: publication) }
    }

    nonisolated func room(_ room: Room, didStartReconnectWithMode reconnectMode: ReconnectMode) {
        let full = reconnectMode == .full
        Task { @MainActor in self.reconnecting(full: full) }
    }

    nonisolated func room(_ room: Room, didCompleteReconnectWithMode reconnectMode: ReconnectMode) {
        Task { @MainActor in self.reconnected() }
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
