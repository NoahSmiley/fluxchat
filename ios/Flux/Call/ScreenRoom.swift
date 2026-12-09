import AVFoundation
import Combine
import FluxCall
import Foundation
import LiveKit

/// Frame keys for the screen room (docs/E2EE.md, "Native stream"): each member's `screen` key from
/// the call's group, under both of their screen room identities (`<userId>` and the desktop's
/// native `<userId>-stream`), handled as the voice room's are (VoiceRoomKeys): the same derivation,
/// every change on one serial queue in the order asked, the desktop's failure tolerance with the
/// latest key installed again while a sender's frames fail (`rearm`), the keys nobody may use any
/// more replaced with random bytes (`retain`, CallE2EE's key schedule; `forget` for a leaver), and
/// no frame let past decryption (no magic bytes, no server trailer). The phone never shares its
/// screen, so it has no sending key here.
final class ScreenRoomKeys: @unchecked Sendable {
    let provider: BaseKeyProvider
    private let queue = DispatchQueue(label: "me.athion.flux.screen-keys")
    private let lock = NSLock()
    /// The latest key per member, to install again while their frames fail.
    private var latest: [String: (index: Int32, key: Data)] = [:]
    /// Ring slots holding a real key, per member (under both identities). On `queue`.
    private var installed: [String: Set<Int32>] = [:]

    init() {
        provider = BaseKeyProvider(options: KeyProviderOptions(
            sharedKey: false,
            ratchetSalt: Data(defaultRatchetSalt.utf8),
            // Keys come from the group, never from ratcheting.
            ratchetWindowSize: 0,
            // No frame passes undecrypted (VoiceRoomKeys): a blank frame with these bytes would.
            uncryptedMagicBytes: Data(),
            failureTolerance: VoiceRoomKeys.failureTolerance,
            keyRingSize: Int32(frameKeyRingSize),
            discardFrameWhenCryptorNotReady: true,
            keyDerivationAlgorithm: .pbkdf2,
            keySize: .bits128
        ))
    }

    /// `member`'s key for an epoch, under both of their identities. Returns once it is in.
    func setMemberKey(_ member: String, index: Int32, key: Data) async {
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            queue.async { [self] in
                for identity in ScreenIdentity.keyIdentities(member) {
                    provider.setKey(keyData: key, participantId: identity, index: index)
                }
                installed[member, default: []].insert(index)
                lock.withLock { latest[member] = (index, key) }
                done.resume()
            }
        }
    }

    /// `member` left the group: nothing they send from now on decrypts here.
    func forget(_ member: String) {
        queue.async { [self] in overwrite(member, installed[member] ?? []) }
    }

    /// As FrameKeySink.retain: of the keys installed, for each of `members` only those at
    /// `indices` stay; every key of anyone else goes.
    func retain(indices: Set<Int32>, members: Set<String>) {
        queue.async { [self] in
            for (member, slots) in installed {
                overwrite(member, members.contains(member) ? slots.subtracting(indices) : slots)
            }
        }
    }

    /// Random bytes at `slots` of `member`, under both identities. On `queue`.
    private func overwrite(_ member: String, _ slots: Set<Int32>) {
        guard !slots.isEmpty else { return }
        for identity in ScreenIdentity.keyIdentities(member) {
            for index in slots.sorted() {
                provider.setKey(keyData: Self.random(), participantId: identity, index: index)
            }
        }
        let left = (installed[member] ?? []).subtracting(slots)
        installed[member] = left.isEmpty ? nil : left
        lock.withLock {
            if let entry = latest[member], slots.contains(entry.index) {
                var key = latest.removeValue(forKey: member)!.key
                key.wipe()
            }
        }
    }

    /// Installs `member`'s latest key again, so libwebrtc tries their keys once more.
    func rearm(_ member: String) {
        queue.async { [self] in
            guard let (index, key) = lock.withLock({ latest[member] }) else { return }
            for identity in ScreenIdentity.keyIdentities(member) {
                provider.setKey(keyData: key, participantId: identity, index: index)
            }
        }
    }

    private static func random() -> Data {
        var bytes = Data(count: 32)
        bytes.withUnsafeMutableBytes { _ = SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!) }
        return bytes
    }
}

/// Someone streaming in the call: a member of the call's group whose stream this phone has seen
/// decrypt with the group's keys. The server's lists alone never make a sharer.
struct StreamSharer: Identifiable, Equatable {
    /// The member.
    var id: String
    /// Who publishes it: the member, or their desktop's native `<userId>-stream`.
    var identity: String
    var hasAudio: Bool
}

/// The stream being watched, as the viewer shows it.
struct WatchedStream: Equatable {
    enum Phase: Equatable {
        /// Subscribed, waiting for a frame that decrypts.
        case starting
        /// Frames decrypt and show.
        case playing
        /// Frames arrive but don't decrypt with the call's keys: nothing is shown.
        case unreadable
        /// The stream ended, its sharer left, or they are no longer in the call's group.
        case ended
    }

    let member: String
    var identity: String
    var phase: Phase = .starting
    var width = 0
    var height = 0
    var fps = 0
    /// "H.264", "HEVC", from the receiver's stats.
    var codec: String?
    /// What the desktop's stats tooltip says (useVideoStats.ts): receive delay, jitter, loss,
    /// frames dropped, freezes.
    var receiveMs: Int?
    var jitterMs: Int?
    var lostPercent: Double?
    var framesDropped: Int?
    var freezes: Int?
    var freezeSeconds: Double?
    /// The stream's audio is published (and so can be turned up or down).
    var hasAudio = false
    /// Its audio decrypts and plays.
    var audioPlaying = false
}

/// The call's screen room (`<channelId>:screen` on the self-hosted LiveKit), where screen shares
/// are watched, end-to-end encrypted with each sharer's `screen` key. The phone joins it with the
/// call, as the desktop's webview does, and only watches: it publishes nothing.
///
/// Nothing the server says decides what plays. On the vendored SDK (third_party/client-sdk-swift)
/// every remote track gets a decryptor whatever the server says of it, and its audio starts at
/// volume 0. Here every screen track also starts stopped (no frame drawn, no sound) and is enabled,
/// drawn and turned up only as the voice room plays a microphone (CallPolicy's `PlaybackPolicy`):
/// once its own cryptor reports a frame that passed authentication under one of the group's keys
/// (`E2EEState.ok`), and only while its sender is a current member of the call's group. A screen
/// share the server marks unencrypted, or one from an identity that maps to no member of the
/// group, is never subscribed to; one the server subscribes the phone to anyway is stopped and
/// let go. A track is stopped before it is unsubscribed.
///
/// Who is streaming is what decrypted, not the server's list: a group member's new screen share is
/// subscribed to, disabled, until a frame of it decrypts (or for 10 seconds), then let go unless it
/// is the one shown. Only those that decrypted are listed. Past that, the phone subscribes only to
/// the stream it shows, where the desktop's webview takes every stream for its thumbnails.
///
/// It tells the room what it decodes (`flux.decode`, for the streamers' codec choice) and which
/// stream it watches (`flux.watching`, for the streamer's cues), as the desktop does.
@MainActor
final class ScreenRoom: NSObject, ObservableObject {
    /// The codecs the phone tells streamers it decodes. H.264 only: every phone decodes HEVC in
    /// hardware, but the native frame cryptor's HEVC path hasn't been checked against the desktop's
    /// streams end to end (docs/STREAMING.md, "Codec choice"), and a codec the phone can't show
    /// would leave it a black stream.
    static let decoders = ["h264"]
    /// How long what the phone shows settles before it tells the room (watching.ts).
    static let watchSettle: Duration = .milliseconds(400)
    /// How long a new stream has to decrypt before it counts as unreadable.
    static let verifyFor: Duration = .seconds(10)

    let keys = ScreenRoomKeys()
    let room: Room
    private let selfId: String

    @Published private(set) var connected = false
    /// The streams that decrypted, of the group's current members.
    @Published private(set) var sharers: [StreamSharer] = []
    /// Members whose screen share the server marks unencrypted: never received or shown.
    @Published private(set) var refused: Set<String> = []
    /// Members whose stream didn't decrypt with the call's keys.
    @Published private(set) var unreadable: Set<String> = []
    @Published private(set) var watched: WatchedStream?
    /// The stream's audio, 0 to 1 (the viewer's slider), on top of deafen.
    @Published var streamVolume: Double = 1 { didSet { applyAudio() } }

    /// The renderer of the watched stream: its own display layer, which the viewer and picture in
    /// picture show.
    private(set) var renderer: StreamRenderer?
    private var deafened = false
    /// The call group's current members (the roster), this phone included.
    private var members: Set<String> = []
    /// Each subscribed screen track's gate, by publication: open once its cryptor reported a frame
    /// that decrypted, since this subscription began.
    private var opened: Set<String> = []
    /// Screen share videos that decrypted here (listed), and those that didn't in time.
    private var verified: Set<String> = []
    private var failed: Set<String> = []
    /// Videos being checked (subscribed only to see them decrypt), with when the check gives up.
    private var checking: [String: Task<Void, Never>] = [:]
    private var subscribing: Set<String> = []
    /// Members whose screen frames are failing to decrypt.
    private var failing: Set<String> = []
    private var ticker: Timer?
    private var watchingTold: Set<String>?
    /// Screen share videos that were published when the phone joined.
    private var presentAtJoin: Set<String> = []
    private var settle: Task<Void, Never>?
    private var stats: Task<Void, Never>?
    #if DEBUG
    /// The interop test's view of what plays (CallProbe): each screen share audio as it is
    /// subscribed, and whether a gate opened.
    var onStreamAudio: ((String, RemoteAudioTrack) -> Void)?
    private(set) var enabledTracks: Set<String> = []
    #endif

    init(selfId: String) {
        self.selfId = selfId
        room = Room(
            connectOptions: ConnectOptions(autoSubscribe: false),
            roomOptions: RoomOptions(
                adaptiveStream: false,
                dynacast: false,
                encryptionOptions: EncryptionOptions(keyProvider: keys.provider, encryptionType: .gcm),
                reportRemoteTrackStatistics: true,
                singlePeerConnection: false
            )
        )
        super.init()
        room.add(delegate: self)
    }

    func connect(url: String, token: String) async throws {
        try await room.connect(url: url, token: token)
        // The screen room's identity is ours, as the voice room's is (docs/E2EE.md, "Whose
        // connection it is"): under anyone else's, the phone leaves it.
        guard room.localParticipant.identity?.stringValue == selfId else {
            await room.disconnect()
            throw CallFailure.wrongIdentity
        }
        // Streams already there when the phone joins start with no cue (watching.ts).
        for participant in room.remoteParticipants.values {
            for publication in participant.videoTracks where publication.source == .screenShareVideo {
                presentAtJoin.insert(publication.sid.stringValue)
            }
        }
        connected = true
        ticker = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.rearmFailing() }
        }
        await tellWatching()
        refresh()
    }

    func disconnect() async {
        ticker?.invalidate()
        ticker = nil
        settle?.cancel()
        stats?.cancel()
        for task in checking.values { task.cancel() }
        checking = [:]
        renderer?.detach()
        renderer = nil
        watched = nil
        for participant in room.remoteParticipants.values {
            for case let publication as RemoteTrackPublication in participant.trackPublications.values where publication.isSubscribed {
                try? await publication.track?.stop()
            }
        }
        room.remove(delegate: self)
        await room.disconnect()
        connected = false
    }

    /// The group's members changed (a join, a leave, a new epoch): who may be shown changes with
    /// them, and streams that didn't decrypt are tried again with the new keys.
    func setMembers(_ roster: Set<String>) {
        guard roster != members else { return }
        // Whoever left: their keys go (CallE2EE's retain does the same at its epochs).
        for member in members.subtracting(roster) { keys.forget(member) }
        members = roster
        failed = []
        refresh()
    }

    /// Deafened, the stream's audio is silent as everyone else is.
    func setDeafened(_ deafened: Bool) {
        self.deafened = deafened
        applyAudio()
    }

    // MARK: Watching

    /// Shows `member`'s stream: subscribes to its video and audio, and to nothing else.
    func watch(_ member: String) {
        guard watched?.member != member else { return }
        stopWatching(tell: false)
        guard let sharer = sharers.first(where: { $0.id == member }) else { return }
        let renderer = StreamRenderer()
        self.renderer = renderer
        watched = WatchedStream(member: member, identity: sharer.identity, hasAudio: sharer.hasAudio)
        subscribeWatched()
        scheduleWatching()
        stats = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                self?.readStats()
            }
        }
    }

    func stopWatching() {
        stopWatching(tell: true)
    }

    private func stopWatching(tell: Bool) {
        stats?.cancel()
        stats = nil
        renderer?.detach()
        renderer = nil
        if let watched, let participant = participant(watched.identity) {
            for case let publication as RemoteTrackPublication in participant.trackPublications.values where isScreen(publication) {
                let sid = publication.sid.stringValue
                // A video still being checked keeps its subscription until the check ends.
                if checking[sid] == nil { release(publication) }
            }
        }
        watched = nil
        if tell { scheduleWatching() }
    }

    /// Subscribes to the watched sharer's screen share and its audio (each disabled until it
    /// decrypts). One the server marks unencrypted is never subscribed to.
    private func subscribeWatched() {
        guard let watched, let participant = participant(watched.identity) else { return }
        for case let publication as RemoteTrackPublication in participant.trackPublications.values where isScreen(publication) {
            guard publication.encryptionType != .none else { continue }
            if publication.isSubscribed, publication.track != nil {
                gate(publication)
            } else {
                subscribe(publication)
            }
        }
    }

    private func subscribe(_ publication: RemoteTrackPublication) {
        let sid = publication.sid.stringValue
        guard !subscribing.contains(sid) else { return }
        subscribing.insert(sid)
        opened.remove(sid)
        Task { [weak self] in
            try? await publication.set(subscribed: true)
            self?.subscribing.remove(sid)
        }
    }

    /// Stops a track, then lets its subscription go: unsubscribing alone only drops the SDK's
    /// reference.
    private func release(_ publication: RemoteTrackPublication) {
        let sid = publication.sid.stringValue
        opened.remove(sid)
        let track = publication.track
        if track is RemoteVideoTrack { renderer?.detach(track as? RemoteVideoTrack) }
        Task {
            try? await track?.stop()
            try? await publication.set(subscribed: false)
        }
        #if DEBUG
        enabledTracks.remove(sid)
        #endif
    }

    /// Where a subscribed track stands: disabled (stopped, silent, not drawn) unless its gate is
    /// open and its sender is a current member. Called on every subscription and every change.
    private func gate(_ publication: RemoteTrackPublication) {
        guard let track = publication.track else { return }
        let sid = publication.sid.stringValue
        let sender = owner(of: publication).map(ScreenIdentity.member(of:))
        // The voice room's rule (CallPolicy's PlaybackPolicy): marked encrypted, a frame of it
        // decrypted since it was subscribed, and its sender in the call's group now.
        let allowed = sender.map {
            PlaybackPolicy.mayPlay(identity: $0, markedEncrypted: publication.encryptionType == .gcm, decrypted: opened.contains(sid),
                                   group: members.subtracting([selfId]), deafened: false)
        } ?? false
        let shown = watched.map { owner(of: publication) == $0.identity } ?? false
        if let video = track as? RemoteVideoTrack {
            if shown { renderer?.attach(video) }
            renderer?.decrypting = shown && allowed
        }
        if let audio = track as? RemoteAudioTrack {
            audio.volume = shown && allowed && !deafened ? streamVolume : 0
            #if DEBUG
            if let watched, shown { onStreamAudio?(watched.member, audio) }
            #endif
        }
        let enable = shown && allowed
        #if DEBUG
        if enable { enabledTracks.insert(sid) } else { enabledTracks.remove(sid) }
        #endif
        Task {
            if enable {
                try? await track.start()
            } else {
                try? await track.stop()
            }
        }
        if var watched, shown {
            if track is RemoteVideoTrack, allowed, watched.phase != .playing { watched.phase = .playing }
            if track is RemoteAudioTrack { watched.audioPlaying = allowed }
            if watched != self.watched { self.watched = watched }
        }
    }

    private func applyAudio() {
        guard let watched, let participant = participant(watched.identity) else { return }
        for case let publication as RemoteTrackPublication in participant.audioTracks where publication.source == .screenShareAudio {
            gate(publication)
        }
    }

    /// Tells the room which member's stream the phone shows at full size, once it has settled.
    private func scheduleWatching() {
        settle?.cancel()
        settle = Task { [weak self] in
            try? await Task.sleep(for: Self.watchSettle)
            guard !Task.isCancelled else { return }
            await self?.tellWatching()
        }
    }

    private func tellWatching() async {
        guard connected else { return }
        let now: Set<String> = watched.map { [$0.member] } ?? []
        guard now != watchingTold else { return }
        // Opening or closing someone's stream, as the desktop cues it (not the first report).
        if let before = watchingTold, !deafened {
            if now.contains(where: { !before.contains($0) }) {
                RoomCues.play(.watchStart)
            } else if before.contains(where: { !now.contains($0) }) {
                RoomCues.play(.watchStop)
            }
        }
        watchingTold = now
        try? await room.localParticipant.set(attributes: [
            // What the phone decodes, for the streamers' codec choice (decode-caps.ts).
            ScreenIdentity.decodeAttribute: ScreenIdentity.formatDecoders(Self.decoders),
            ScreenIdentity.watchingAttribute: ScreenIdentity.formatWatching(now),
        ])
    }

    // MARK: Who streams

    private func participant(_ identity: String) -> RemoteParticipant? {
        room.remoteParticipants.values.first { $0.identity?.stringValue == identity }
    }

    private func owner(of publication: TrackPublication) -> String? {
        room.remoteParticipants.values.first { $0.trackPublications[publication.sid] != nil }?.identity?.stringValue
    }

    private func isScreen(_ publication: TrackPublication) -> Bool {
        publication.source == .screenShareVideo || publication.source == .screenShareAudio
    }

    /// Rebuilds who is streaming from what decrypted, starts checking new streams of the group's
    /// members, and keeps every subscribed track's gate current.
    fileprivate func refresh() {
        var byMember: [String: StreamSharer] = [:]
        var clear: Set<String> = []
        var badKeys: Set<String> = []
        for participant in room.remoteParticipants.values {
            guard let identity = participant.identity?.stringValue else { continue }
            let member = ScreenIdentity.member(of: identity)
            // Only the group's members: an identity that maps to nobody in the call is never taken.
            guard member != selfId, members.contains(member) else { continue }
            for case let publication as RemoteTrackPublication in participant.videoTracks where publication.source == .screenShareVideo {
                let sid = publication.sid.stringValue
                if publication.encryptionType == .none {
                    clear.insert(member)
                    if publication.isSubscribed { release(publication) }
                    continue
                }
                if verified.contains(sid) {
                    if byMember[member] != nil, !ScreenIdentity.isStream(identity) { continue }
                    let audio = participant.audioTracks.contains { $0.source == .screenShareAudio && $0.encryptionType != .none }
                    byMember[member] = StreamSharer(id: member, identity: identity, hasAudio: audio)
                } else if failed.contains(sid) {
                    badKeys.insert(member)
                } else if checking[sid] == nil {
                    check(publication)
                }
            }
        }
        let next = byMember.values.sorted { $0.id < $1.id }
        if next != sharers {
            cue(from: sharers, to: next)
            sharers = next
        }
        if clear != refused { refused = clear }
        if badKeys != unreadable { unreadable = badKeys }
        // Every subscribed screen track, gated again (a member may have left the group).
        for participant in room.remoteParticipants.values {
            for case let publication as RemoteTrackPublication in participant.trackPublications.values where isScreen(publication) && publication.isSubscribed {
                gate(publication)
            }
        }
        followWatched(byMember)
    }

    /// A stream starting or ending (the desktop's cues): not for one that was there when the phone
    /// joined, and not while deafened.
    private func cue(from old: [StreamSharer], to new: [StreamSharer]) {
        guard !deafened else { return }
        let before = Set(old.map(\.id))
        let after = Set(new.map(\.id))
        let started = new.filter { !before.contains($0.id) && !startedBeforeJoin($0) }
        if !started.isEmpty {
            RoomCues.play(.streamStart)
        } else if !before.subtracting(after).isEmpty {
            RoomCues.play(.streamEnd)
        }
    }

    private func startedBeforeJoin(_ sharer: StreamSharer) -> Bool {
        participant(sharer.identity)?.videoTracks.contains { presentAtJoin.contains($0.sid.stringValue) } ?? false
    }

    /// A new stream of a member: subscribed to, disabled, until a frame decrypts or the check gives
    /// up. Neither its picture nor its sound is shown meanwhile.
    private func check(_ publication: RemoteTrackPublication) {
        let sid = publication.sid.stringValue
        checking[sid] = Task { [weak self] in
            try? await Task.sleep(for: Self.verifyFor)
            guard !Task.isCancelled, let self else { return }
            self.checking[sid] = nil
            guard !self.verified.contains(sid) else { return }
            self.failed.insert(sid)
            if self.watched.map({ self.owner(of: publication) == $0.identity }) != true { self.release(publication) }
            self.refresh()
        }
        if publication.isSubscribed { gate(publication) } else { subscribe(publication) }
    }

    /// Once a second: the members whose screen frames fail are given their latest key again, so a
    /// sender who moves to a key this phone has is shown again (the voice room's `rearm`).
    private func rearmFailing() {
        for member in failing where members.contains(member) { keys.rearm(member) }
    }

    private func followWatched(_ byMember: [String: StreamSharer]) {
        guard var watched else { return }
        if let sharer = byMember[watched.member] {
            if sharer.identity != watched.identity {
                // They moved from a browser share to the native one: follow it.
                watched.identity = sharer.identity
                watched.phase = .starting
                renderer?.reset()
            }
            watched.hasAudio = sharer.hasAudio
            if watched.phase == .ended { watched.phase = .starting }
            if watched != self.watched { self.watched = watched }
            subscribeWatched()
        } else if watched.phase != .ended {
            watched.phase = .ended
            watched.audioPlaying = false
            renderer?.reset()
            self.watched = watched
        }
    }

    fileprivate func subscribed(_ publication: RemoteTrackPublication) {
        let sid = publication.sid.stringValue
        // A new subscription has a new cryptor: nothing it said before counts.
        opened.remove(sid)
        let wanted = checking[sid] != nil || watched.map { owner(of: publication) == $0.identity } == true
        guard wanted, publication.encryptionType != .none else {
            release(publication)
            return
        }
        gate(publication)
    }

    fileprivate func encryption(_ publication: TrackPublication, _ state: E2EEState) {
        guard let remote = publication as? RemoteTrackPublication, isScreen(remote) else { return }
        let sid = remote.sid.stringValue
        if let member = owner(of: remote).map(ScreenIdentity.member(of:)) {
            switch state {
            case .ok: failing.remove(member)
            case .decryption_failed, .missing_key, .internal_error: failing.insert(member)
            default: break
            }
        }
        if state == .ok {
            opened.insert(sid)
            if remote.source == .screenShareVideo, !verified.contains(sid) {
                verified.insert(sid)
                failed.remove(sid)
                checking.removeValue(forKey: sid)?.cancel()
                // Checked: let it go unless it is the one shown.
                if watched.map({ owner(of: remote) == $0.identity }) != true { release(remote) }
            }
        }
        if var watched, owner(of: remote) == watched.identity, remote.source == .screenShareVideo {
            switch state {
            case .decryption_failed, .missing_key, .internal_error: watched.phase = .unreadable
            default: break
            }
            if watched != self.watched { self.watched = watched }
        }
        refresh()
    }

    // MARK: What the stream is

    private func readStats() {
        guard var watched, let renderer else { return }
        let frames = renderer.takeFrameStats()
        watched.width = frames.width
        watched.height = frames.height
        watched.fps = frames.fps
        if let track = renderer.track, let statistics = track.statistics, let inbound = statistics.inboundRtpStream.first {
            let codecs = Dictionary(statistics.codec.map { ($0.id, $0.mimeType ?? "") }, uniquingKeysWith: { a, _ in a })
            let mime = inbound.codecId.flatMap { codecs[$0] }?.lowercased()
            watched.codec = switch mime {
            case "video/h264": "H.264"
            case "video/h265": "HEVC"
            case "video/av1": "AV1"
            case "video/vp8": "VP8"
            case "video/vp9": "VP9"
            default: mime.map { String($0.dropFirst("video/".count)).uppercased() }
            }
            let emitted = Double(inbound.jitterBufferEmittedCount ?? 0)
            let decoded = Double(inbound.framesDecoded ?? 0)
            if emitted > 0, decoded > 0, let jitter = inbound.jitterBufferDelay, let decode = inbound.totalDecodeTime {
                watched.receiveMs = Int(((jitter / emitted) + (decode / decoded)) * 1000)
            }
            watched.jitterMs = inbound.jitter.map { Int($0 * 1000) }
            if let received = inbound.packetsReceived, let lost = inbound.packetsLost, Double(received) + Double(max(0, lost)) > 0 {
                watched.lostPercent = Double(max(0, lost)) / (Double(received) + Double(max(0, lost))) * 100
            }
            watched.framesDropped = inbound.framesDropped.map { Int($0) }
            watched.freezes = inbound.freezeCount.map { Int($0) }
            watched.freezeSeconds = inbound.totalFreezesDuration
        }
        if watched != self.watched { self.watched = watched }
    }

    #if DEBUG
    /// For the interop test: every screen share publication the room has, and what the phone did
    /// with it.
    func probeReport() -> [[String: Any]] {
        room.remoteParticipants.values.flatMap { participant -> [[String: Any]] in
            let identity = participant.identity?.stringValue ?? "?"
            return participant.trackPublications.values.filter(isScreen).map { publication in
                let sid = publication.sid.stringValue
                return [
                    "identity": identity,
                    "source": publication.source == .screenShareVideo ? "video" : "audio",
                    "flagged": publication.encryptionType != .none,
                    "subscribed": publication.isSubscribed,
                    "opened": opened.contains(sid),
                    "verified": verified.contains(sid),
                    "enabled": enabledTracks.contains(sid),
                ]
            }
        }
    }
    #endif
}

extension ScreenRoom: RoomDelegate {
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
        Task { @MainActor in self.subscribed(publication) }
    }

    nonisolated func room(_ room: Room, trackPublication: TrackPublication, didUpdateE2EEState state: E2EEState) {
        guard !(trackPublication is LocalTrackPublication) else { return }
        Task { @MainActor in self.encryption(trackPublication, state) }
    }

    nonisolated func room(_ room: Room, didCompleteReconnectWithMode reconnectMode: ReconnectMode) {
        Task { @MainActor in
            guard self.room.localParticipant.identity?.stringValue != self.selfId else { return }
            await self.room.disconnect()
        }
    }

    nonisolated func room(_ room: Room, didDisconnectWithError error: LiveKitError?) {
        Task { @MainActor in
            self.connected = false
            self.sharers = []
            if var watched = self.watched {
                watched.phase = .ended
                self.watched = watched
            }
        }
    }
}

/// Draws one stream into its own `AVSampleBufferDisplayLayer`, which the viewer and picture in
/// picture both show. Nothing reaches the layer while the gate is shut (`decrypting`): until the
/// stream's cryptor has decrypted a frame, and while its sender is a member of the call's group.
final class StreamRenderer: NSObject, VideoRenderer, @unchecked Sendable {
    let layer = AVSampleBufferDisplayLayer()
    private let lock = NSLock()
    private var _decrypting = false
    private var frames = 0
    private var size = (width: 0, height: 0)
    private var since = Date()
    private(set) var track: RemoteVideoTrack?
    #if DEBUG
    /// The interop test reads what each frame shows (CallProbe).
    nonisolated(unsafe) var onFrame: ((VideoFrame) -> Void)?
    #endif

    override init() {
        layer.videoGravity = .resizeAspect
        super.init()
    }

    var decrypting: Bool {
        get { lock.withLock { _decrypting } }
        set { lock.withLock { _decrypting = newValue } }
    }

    @MainActor func attach(_ track: RemoteVideoTrack) {
        guard self.track !== track else { return }
        self.track?.remove(videoRenderer: self)
        self.track = track
        track.add(videoRenderer: self)
    }

    /// Lets go of `track` (or whatever it shows) and clears the picture.
    @MainActor func detach(_ track: RemoteVideoTrack? = nil) {
        if let track, track !== self.track { return }
        decrypting = false
        self.track?.remove(videoRenderer: self)
        self.track = nil
        layer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
    }

    /// The sharer switched streams: what shows goes until the new one decrypts.
    @MainActor func reset() {
        detach()
    }

    /// Frames shown since the last call, as a rate, and the latest size.
    func takeFrameStats() -> (width: Int, height: Int, fps: Int) {
        lock.withLock {
            let elapsed = max(Date().timeIntervalSince(since), 0.001)
            let fps = Int((Double(frames) / elapsed).rounded())
            frames = 0
            since = Date()
            return (size.width, size.height, fps)
        }
    }

    // MARK: VideoRenderer

    @MainActor var isAdaptiveStreamEnabled: Bool { false }
    @MainActor var adaptiveStreamSize: CGSize { .zero }

    nonisolated func render(frame: VideoFrame) {
        guard decrypting, let sample = frame.toCMSampleBuffer() else { return }
        lock.withLock {
            frames += 1
            let rotated = frame.rotation == ._90 || frame.rotation == ._270
            size = rotated ? (Int(frame.dimensions.height), Int(frame.dimensions.width)) : (Int(frame.dimensions.width), Int(frame.dimensions.height))
        }
        #if DEBUG
        onFrame?(frame)
        #endif
        let layer = layer
        DispatchQueue.main.async {
            let renderer = layer.sampleBufferRenderer
            if renderer.status == .failed { renderer.flush() }
            renderer.enqueue(sample)
        }
    }
}
