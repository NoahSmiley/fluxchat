import FluxCall
import Foundation
import LiveKit

/// Frame keys for the voice room (docs/E2EE.md, "Frame keys"): the 32 bytes the call's MLS group
/// exports for each participant, handed to LiveKit as raw key material for that participant's
/// identity, at ring index `epoch mod 16`. LiveKit derives the AES-GCM key from them with PBKDF2
/// (SHA-256, 100,000 rounds, salt `LKFrameEncryptionKey`, 128 bits): the same as the desktop's
/// native engine (crates/flux-voice/src/e2ee.rs) and its webview (src/lib/e2ee/livekit-keys.ts).
///
/// The sender encrypts with the index the provider's current key index says, which installing a
/// key never moves (per-participant keys): our own key for a new epoch goes in, and is sent with,
/// only at `e2ee_execute`. Until our first key is in, LiveKit has no key for us and drops every
/// frame: a call fails closed, it never goes out in clear.
final class VoiceRoomKeys: FrameKeySink, @unchecked Sendable {
    let provider: BaseKeyProvider
    private let selfId: String
    /// Our own keys go in one at a time, so the last one asked for is the one sent with.
    private let own = DispatchQueue(label: "me.athion.flux.call-own-key")

    init(selfId: String) {
        self.selfId = selfId
        provider = BaseKeyProvider(options: KeyProviderOptions(
            sharedKey: false,
            // LiveKit's defaults, as the desktop's: the PBKDF2 salt and AES-128.
            ratchetSalt: Data(defaultRatchetSalt.utf8),
            // Keys come from the group, never from ratcheting: a frame that doesn't decrypt is
            // dropped, not a reason to derive a different key.
            ratchetWindowSize: 0,
            // Keep trying a sender's keys however many frames failed. (The desktop's native
            // engine counts to 10 and then installs the last key again to re-arm libwebrtc; a
            // negative tolerance never disarms, so nothing needs re-arming.) A frame that doesn't
            // decrypt is still dropped.
            failureTolerance: -1,
            keyRingSize: Int32(frameKeyRingSize),
            keyDerivationAlgorithm: .pbkdf2,
            keySize: .bits128
        ))
    }

    func setRemoteKey(_ purpose: FramePurpose, identity: String, index: Int32, key: Data) async {
        // The phone joins only the voice room; screen keys are the desktop's.
        guard purpose == .voice else { return }
        let provider = provider
        // A PBKDF2 run: off the main thread.
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            DispatchQueue.global(qos: .userInitiated).async {
                provider.setKey(keyData: key, participantId: identity, index: index)
                done.resume()
            }
        }
    }

    func setOwnKey(_ purpose: FramePurpose, index: Int32, key: Data) {
        guard purpose == .voice else { return }
        let (provider, selfId) = (provider, selfId)
        own.async {
            provider.setKey(keyData: key, participantId: selfId, index: index)
            provider.setCurrentKeyIndex(index)
        }
    }
}

/// The voice room of one call (`<channelId>` on the self-hosted LiveKit): our microphone, and the
/// others' microphones, each encrypted with its sender's key. Only microphones LiveKit says are
/// encrypted are subscribed to; one published in clear is never received or played, as the
/// desktop never plays one.
@MainActor
final class VoiceRoom: NSObject {
    /// What the call shows of someone else in it.
    struct Remote: Equatable {
        /// Their microphone is published, encrypted and not muted.
        var micLive = false
        /// Their microphone is published without encryption: not played.
        var unencrypted = false
        /// Frames from them don't decrypt with the keys this phone has.
        var unreadable = false
        /// Their own deafen (participant metadata `{"deafened": true}`).
        var deafened = false
    }

    let keys: VoiceRoomKeys
    let room: Room
    private let selfId: String
    private(set) var speaking: Set<String> = []
    private(set) var remote: [String: Remote] = [:]
    /// Our microphone went out through an encrypting cryptor (nil before it's published).
    private(set) var localEncrypted: Bool?
    /// What LiveKit's cryptor last said of our microphone.
    private(set) var localE2EEState: E2EEState?
    private var deafened = false
    private var unreadable: Set<String> = []
    private var subscribing: Set<String> = []

    var onChange: (() -> Void)?
    var onDisconnected: ((Error?) -> Void)?
    /// Each remote microphone as it is subscribed (the test probe listens to them).
    var onRemoteAudio: ((String, RemoteAudioTrack) -> Void)?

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
    /// The first time it publishes, and checks the server took it as encrypted.
    func setMicrophone(enabled: Bool, bitrate: Int) async throws {
        let publication = try await room.localParticipant.setMicrophone(enabled: enabled, publishOptions: Self.publishOptions(bitrate: bitrate))
        guard enabled, let publication else { return }
        // LiveKit attaches a cryptor only when the server's answer marks the track encrypted; a
        // server that dropped the mark would otherwise get the microphone in clear.
        if publication.encryptionType != .gcm {
            localEncrypted = false
            try? await room.localParticipant.unpublish(publication: publication)
            throw CallFailure.unencryptedMicrophone
        }
        localEncrypted = true
    }

    /// Silences everyone (and says so, as the desktop does, in our metadata).
    func setDeafened(_ deafened: Bool, announce: Bool) async {
        self.deafened = deafened
        applyVolumes()
        if announce {
            let metadata = deafened ? #"{"deafened":true}"# : #"{"deafened":false}"#
            try? await room.localParticipant.set(metadata: metadata)
        }
    }

    func disconnect() async {
        room.remove(delegate: self)
        await room.disconnect()
    }

    private func applyVolumes() {
        for participant in room.remoteParticipants.values {
            for publication in participant.audioTracks {
                (publication.track as? RemoteAudioTrack)?.volume = deafened ? 0 : 1
            }
        }
    }

    /// Reads who is here and what they send, and subscribes to every encrypted microphone.
    fileprivate func refresh() {
        var next: [String: Remote] = [:]
        for participant in room.remoteParticipants.values {
            guard let identity = participant.identity?.stringValue, !Self.isWatcher(identity) else { continue }
            var entry = Remote()
            entry.deafened = Self.isDeafened(participant.metadata)
            entry.unreadable = unreadable.contains(identity)
            for case let publication as RemoteTrackPublication in participant.audioTracks where publication.source == .microphone {
                if publication.encryptionType == .none {
                    entry.unencrypted = true
                    if publication.isSubscribed { Task { try? await publication.set(subscribed: false) } }
                    continue
                }
                entry.micLive = entry.micLive || !publication.isMuted
                let key = publication.sid.stringValue
                if !publication.isSubscribed, !subscribing.contains(key) {
                    subscribing.insert(key)
                    Task { [weak self] in
                        try? await publication.set(subscribed: true)
                        self?.subscribing.remove(key)
                    }
                }
            }
            next[identity] = entry
        }
        remote = next
        speaking = Set(room.activeSpeakers.compactMap { $0.identity?.stringValue })
        onChange?()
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

    fileprivate func subscribed(_ identity: String, _ track: RemoteAudioTrack) {
        track.volume = deafened ? 0 : 1
        onRemoteAudio?(identity, track)
        refresh()
    }

    fileprivate func encryption(_ identity: String, local: Bool, _ state: E2EEState) {
        guard !local else {
            localE2EEState = state
            return
        }
        let failing = state == .decryption_failed || state == .missing_key || state == .internal_error
        if failing { unreadable.insert(identity) } else if state == .ok { unreadable.remove(identity) }
        refresh()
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
        Task { @MainActor in self.refresh() }
    }

    nonisolated func room(_ room: Room, participant: RemoteParticipant, didSubscribeTrack publication: RemoteTrackPublication) {
        guard let identity = participant.identity?.stringValue, let track = publication.track as? RemoteAudioTrack else { return }
        Task { @MainActor in self.subscribed(identity, track) }
    }

    nonisolated func room(_ room: Room, participant: Participant, trackPublication: TrackPublication, didUpdateIsMuted isMuted: Bool) {
        Task { @MainActor in self.refresh() }
    }

    nonisolated func room(_ room: Room, participant: Participant, didUpdateMetadata metadata: String?) {
        Task { @MainActor in self.refresh() }
    }

    nonisolated func room(_ room: Room, didUpdateSpeakingParticipants participants: [Participant]) {
        Task { @MainActor in self.refresh() }
    }

    nonisolated func room(_ room: Room, trackPublication: TrackPublication, didUpdateE2EEState state: E2EEState) {
        let local = trackPublication is LocalTrackPublication
        let sid = trackPublication.sid
        let owner: Participant? = local ? room.localParticipant : room.remoteParticipants.values.first { $0.trackPublications[sid] != nil }
        guard let identity = owner?.identity?.stringValue else { return }
        Task { @MainActor in self.encryption(identity, local: local, state) }
    }

    nonisolated func room(_ room: Room, didDisconnectWithError error: LiveKitError?) {
        Task { @MainActor in self.onDisconnected?(error) }
    }
}
