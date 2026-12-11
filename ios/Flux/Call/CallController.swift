import AVFoundation
import Combine
import FluxCall
import FluxChat
import FluxProtocol
import Foundation
import LiveKit
import UIKit
import UserNotifications

/// Someone in the call, as the call bar and the stage show them.
struct CallFace: Identifiable, Equatable {
    let id: String
    let name: String
    let image: String?
    var talking: Bool
    var muted: Bool
    var deafened: Bool
    /// The mute or deafen is a moderator's.
    var moderated = false
    /// The gateway has them in the room, the call's LiveKit room not yet (this phone: until its
    /// call connects).
    var connecting = false
}

/// The phone's one call: joining a room (or knocking on a locked one), talking and listening with
/// the desktop's end-to-end encryption (docs/E2EE.md), mute, deafen and leaving. One per signed-in
/// session; `join(_:)` is the way in from anywhere in the app.
///
/// How a join goes, as the desktop's (src/stores/voice/session.ts):
/// 1. LiveKit access for the room (`POST /api/voice/token`): a locked room that won't let this
///    person in answers 403, and they knock instead.
/// 2. The voice room connects with frame encryption on, the microphone published but silent:
///    LiveKit has no key to send with yet, so it drops every frame.
/// 3. The gateway hears the join (`e2ee: 1`), and the call's MLS member (CallE2EE) sends its
///    KeyPackage. Once the group has it in, its keys go to LiveKit and the call is heard both ways.
///
/// After a gateway reconnect the join is said again and the encryption starts over as a newcomer,
/// as the desktop does: the server may have lost this phone's place in the group, and within the
/// 15 seconds it holds a dropped seat, that rejoin is announced to nobody.
@MainActor
final class CallController: ObservableObject {
    enum Phase: Equatable {
        case idle
        /// Knocked on a locked room; joins once someone inside lets this person in.
        case knocking
        case connecting
        case connected
    }

    @Published private(set) var phase: Phase = .idle
    /// The room of the call (or of the knock).
    @Published private(set) var roomId: String?
    @Published private(set) var joinedAt: Date?
    @Published private(set) var isMuted = false
    @Published private(set) var isDeafened = false
    /// A moderator's mute and deafen of this person, as the gateway says.
    @Published private(set) var serverMuted = false
    @Published private(set) var serverDeafened = false
    /// The microphone permission. Without it the call is listen-only.
    @Published private(set) var micAllowed = true
    @Published private(set) var encryption: CallE2EE.Status?
    @Published private(set) var faces: [CallFace] = []
    /// Device keys this phone hadn't seen for their people, not yet acknowledged (they stay across
    /// calls and launches until "Got it").
    @Published private(set) var newDeviceKeys: [KnownKeys.NewKey] = []
    /// People this phone can't hear: their microphone isn't encrypted, or doesn't decrypt.
    @Published private(set) var unheard: Set<String> = []
    /// What the call's group says that people need to know (CallSecurityWatch): key holders the
    /// call doesn't show, two devices for one person, other devices of this account. Each stays
    /// until acknowledged (`acknowledgeSecurity`), even once its cause is gone.
    @Published private(set) var security = CallSecurityAssessment()
    /// Key holders the call doesn't show: the server added a listener (CallSecurity.tsx).
    var hiddenHolders: [String] { security.hidden }
    /// Of those, the ones who no longer hold keys unshown: someone may have been listening.
    @Published private(set) var formerlyHidden: [String] = []
    /// Key holders whose audio hasn't decrypted here for a while.
    @Published private(set) var unreadableHolders: [String] = []
    /// The microphone reaches the encoder (the room's source gate is open).
    @Published private(set) var micSourceOpen = false
    /// What went wrong, in a sentence, until the next join or dismissal.
    @Published var problem: String?
    /// How loud this phone plays each person, 0 to 2 (1 as they send it), by user id: the stage's
    /// volume, kept for the app's session as the desktop keeps it.
    @Published private(set) var volumes: [String: Double] = [:]

    /// True from the join until the call ends: the gateway then stays open in the background.
    var inCall: Bool { phase == .connecting || phase == .connected }

    /// The room's name, for the bar.
    var roomName: String {
        guard let roomId else { return "" }
        return chat.channel(roomId)?.name ?? "Room"
    }

    /// The call ended (left, moved out, dropped), for the session.
    var onEnded: (() -> Void)?

    var selfId: String { me.id }

    /// The name this server shows for someone.
    func displayName(of userId: String) -> String {
        chat.displayName(of: userId)
    }

    /// The person has seen the new device keys: they're kept as seen.
    func dismissNewDeviceKeys() {
        knownKeys.acknowledge()
        newDeviceKeys = []
    }

    /// The person has seen the security warnings: those whose cause is gone are cleared.
    func acknowledgeSecurity() {
        securityWatch.acknowledge()
        refreshSecurity()
    }

    private let me: User
    private let api: APIClient
    private let chat: ChatStore
    private let gateway: Gateway
    private let knownKeys: KnownKeys
    private var voice: VoiceRoom?
    /// The call's screen room (Call/ScreenRoom.swift), beside the voice room.
    private var screen: ScreenRoom?
    private var e2ee: CallE2EE?
    /// Counts joins and leaves, so the end of an older one changes nothing.
    private var generation = 0
    /// The gateway has the join for the current room.
    private var announced = false
    /// This person showed up in the room's occupants since the join was said.
    private var seenInRoom = false
    private var mutedBeforeDeafen = false
    /// The security check through this call.
    private var securityWatch = CallSecurityWatch()
    private var securityRecheck: Task<Void, Never>?
    /// This device's fingerprint in the call (its identity's).
    private var ownFingerprint = ""
    private var interruption: AnyCancellable?
    private var chatWatch: AnyCancellable?
    /// The call's streams, music and soundboard (Call/RoomMedia.swift).
    let media: RoomMedia
    #if DEBUG
    let probe = CallProbe.fromLaunchArguments()
    #endif

    init(me: User, api: APIClient, chat: ChatStore, gateway: Gateway, knownKeysFile: URL) {
        self.me = me
        self.api = api
        self.chat = chat
        self.gateway = gateway
        media = RoomMedia(me: me, api: api, chat: chat, gateway: gateway)
        #if DEBUG
        RoomProbe.shared?.media = media
        #endif
        knownKeys = KnownKeys(file: knownKeysFile)
        newDeviceKeys = knownKeys.pending
        interruption = NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)
            .sink { [weak self] note in
                let ended = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) == AVAudioSession.InterruptionType.ended.rawValue
                Task { @MainActor in if ended { self?.interruptionEnded() } }
            }
    }

    // MARK: What the app asks for

    /// Joins the call in a voice channel or room, or knocks on it if it's locked to this person.
    /// Joining another room leaves the one the phone is in.
    func join(_ roomId: String) {
        join(roomId, letIn: false)
    }

    /// `letIn`: the server already lets this person in (their knock was accepted, an admin moved
    /// them), which the lock on the room's row doesn't show; the desktop joins straight away too.
    private func join(_ roomId: String, letIn: Bool) {
        if self.roomId == roomId, inCall { return }
        if phase != .idle { end(announce: true) }
        problem = nil
        guard let room = chat.channel(roomId) else {
            problem = "That room is gone."
            return
        }
        if !letIn, mustKnock(room) { return knock(room) }
        generation += 1
        let attempt = generation
        self.roomId = roomId
        phase = .connecting
        isMuted = false
        isDeafened = false
        mutedBeforeDeafen = false
        serverMuted = false
        serverDeafened = false
        announced = false
        seenInRoom = false
        refreshFaces()
        Task { await connect(roomId, attempt: attempt) }
    }

    func leave() {
        guard phase != .idle else { return }
        end(announce: true)
    }

    /// The user's own mute: one layer of what holds the microphone back (as the desktop's gate),
    /// so unmuting never undoes a deafen or a moderator's mute.
    func toggleMute() {
        guard inCall else { return }
        if !micAllowed {
            problem = "Flux can't use the microphone. Allow it in Settings to talk."
            return
        }
        isMuted.toggle()
        applyMicrophone()
        refreshFaces()
    }

    /// Silences everyone and holds the microphone back. Undeafening restores the mute from before,
    /// unless the user unmuted in between.
    func toggleDeafen() {
        guard inCall else { return }
        let deafened = !isDeafened
        if deafened {
            mutedBeforeDeafen = isMuted
            isMuted = true
        } else if isMuted {
            isMuted = mutedBeforeDeafen
        }
        isDeafened = deafened
        applyMicrophone()
        applyDeafen(announce: true)
        refreshFaces()
    }

    /// How loud `userId` plays here, 0 to 2, from now on and in later calls of this session.
    func setVolume(_ volume: Double, for userId: String) {
        let clamped = min(max(volume, 0), 2)
        guard volumes[userId] != clamped else { return }
        volumes[userId] = clamped
        voice?.setPersonVolume(clamped, for: userId)
    }

    func cancelKnock() {
        guard phase == .knocking else { return }
        phase = .idle
        roomId = nil
    }

    // MARK: What the session passes on

    func handle(_ event: ServerEvent) {
        switch event {
        case .voice(let voice):
            handle(voice)
        case .room(let event):
            if inCall { media.handle(event) }
        case let .voiceState(channelId, participants):
            guard channelId == roomId, inCall else { return }
            let mine = participants.first { $0.userId == me.id }
            if let mine {
                seenInRoom = true
                setModeration(muted: mine.serverMuted, deafened: mine.serverDeafened)
            } else if seenInRoom, phase == .connected {
                // Taken out of the call (another device of theirs, an admin): the server's word.
                end(announce: false)
                return
            }
            refreshFaces()
        case let .channelDeleted(channelId, _):
            if channelId == roomId { end(announce: false) }
        default:
            break
        }
    }

    /// Every new gateway socket: the server hears where this phone is again, and its place in the
    /// call's group is asked for again from scratch.
    func gatewayConnected() {
        guard phase == .connected, let roomId else { return }
        announce(roomId)
    }

    /// The session is ending (sign-out): the call ends with it.
    func shutDown() {
        if phase != .idle { end(announce: true) }
        interruption = nil
    }

    // MARK: Joining

    private func connect(_ roomId: String, attempt: Int) async {
        micAllowed = await CallAudio.requestMicrophone()
        guard attempt == generation else { return }
        // Listen-only: the bar says Unmute, and a tap says why it can't.
        if !micAllowed { isMuted = true }
        let token: VoiceToken
        do {
            token = try await api.voiceToken(channelId: roomId)
        } catch let error as APIError where error.kind == .forbidden {
            guard attempt == generation, let room = chat.channel(roomId) else { return }
            // Locked since the list was drawn: knock, as the desktop would have.
            phase = .idle
            return knock(room)
        } catch {
            return fail(attempt, "Couldn't join the call: \(error.localizedDescription)")
        }
        guard attempt == generation else { return }
        let voice = VoiceRoom(selfId: me.id)
        voice.personVolumes = volumes
        voice.onChange = { [weak self, weak voice] in
            guard let self, let voice, self.voice === voice else { return }
            self.refreshFaces()
        }
        voice.onDisconnected = { [weak self, weak voice] error in
            guard let self, let voice, self.voice === voice, self.phase != .idle else { return }
            // The call is over for this phone, whatever ended it: no reconnect with this token. A
            // way back in is a new join, with a new token and a new gateway join.
            self.end(announce: true)
            self.problem = Self.whyItEnded(error)
        }
        voice.onFailed = { [weak self, weak voice] failure in
            guard let self, let voice, self.voice === voice, self.phase != .idle else { return }
            self.end(announce: true)
            self.problem = failure.errorDescription
        }
        #if DEBUG
        probe?.attach(voice, controller: self)
        #endif
        self.voice = voice
        let screen = ScreenRoom(selfId: me.id)
        self.screen = screen
        #if DEBUG
        RoomProbe.shared?.attach(screen)
        #endif
        do {
            try CallAudio.start(silent: silentCall)
            try await voice.connect(url: token.url, token: token.token)
        } catch let failure as CallFailure {
            return fail(attempt, failure.errorDescription ?? "Couldn't connect to the call.")
        } catch {
            return fail(attempt, "Couldn't connect to the call: \(error.localizedDescription)")
        }
        guard attempt == generation else { return }
        phase = .connected
        joinedAt = Date()
        media.callStarted(roomId: roomId, token: token, screen: screen)
        announce(roomId)
        applyMicrophone()
        refreshFaces()
    }

    /// Tells the gateway this phone is in the call and (re)starts its encryption. Without a socket
    /// it waits for the next one (`gatewayConnected`): the KeyPackage must follow the join on the
    /// same socket.
    private func announce(_ roomId: String) {
        e2ee?.dispose()
        e2ee = nil
        encryption = CallE2EE.Status(state: .securing, epoch: nil, callCode: nil, roster: [])
        // Until the new group forms, nobody is heard and nothing goes out.
        voice?.group = []
        voice?.canSend = false
        // Occupants from before this join (a reconnect's greeting, sent before the server has
        // it) don't list this phone yet; that isn't being taken out.
        seenInRoom = false
        announced = gateway.send(.voiceJoin(channelId: roomId))
        guard announced, let voice else { return }
        let member: CallMember
        do {
            // The seed is wiped once the member is made from it.
            member = try CallIdentity.withSeed(for: me.id) { try CallMember(identity: $0, userId: me.id) }
        } catch {
            encryption = CallE2EE.Status(state: .failed, epoch: nil, callCode: nil, roster: [])
            problem = "This phone has no call key, so the call can't be encrypted."
            return
        }
        ownFingerprint = member.fingerprint
        let gateway = gateway
        let keys = screen.map { CallKeySink(voice: voice.keys, screen: $0.keys) as FrameKeySink } ?? voice.keys
        let call = CallE2EE(channelId: roomId, member: member, keys: keys) { event in
            gateway.send(event)
        }
        #if DEBUG
        call.log = { print("[call e2ee] \($0)") }
        #endif
        call.onStatus = { [weak self] status in self?.encryptionChanged(status) }
        e2ee = call
    }

    private func encryptionChanged(_ status: CallE2EE.Status) {
        encryption = status
        // Only the people holding the keys now are heard, and the microphone goes out only with a
        // key of the group.
        voice?.group = Set(status.roster.map(\.userId)).subtracting([me.id])
        voice?.canSend = status.canSend
        media.setMembers(Set(status.roster.map(\.userId)).subtracting([me.id]))
        refreshSecurity()
    }

    /// A new device key while the app is off screen (a call goes on with the phone locked): a
    /// notification says so, as the bar would.
    private func notifyOffScreen(_ fresh: [KnownKeys.NewKey]) {
        guard UIApplication.shared.applicationState != .active else { return }
        let names = fresh.map { chat.displayName(of: $0.userId) }
        let content = UNMutableNotificationContent()
        content.title = "Compare this call's code"
        content.body = "\(names.joined(separator: " and ")) \(names.count == 1 ? "is" : "are") on a device key you haven't seen for them before."
        content.threadIdentifier = "call-keys"
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "call-key-\(UUID().uuidString)", content: content, trigger: nil))
    }

    private func knock(_ room: Channel) {
        generation += 1
        roomId = room.id
        phase = .knocking
        if !gateway.send(.roomKnock(channelId: room.id)) {
            problem = "Couldn't knock: you're offline."
            phase = .idle
            roomId = nil
        }
    }

    /// The desktop's rule (JoinVoiceSection.tsx): a locked room lets in its runner, admins and the
    /// people already in it; everyone else knocks.
    private func mustKnock(_ room: Channel) -> Bool {
        guard room.isLocked, room.creatorId != me.id else { return false }
        let role = chat.members[me.id]?.role
        if role == "owner" || role == "admin" { return false }
        return !(chat.voiceStates[room.id] ?? []).contains { $0.userId == me.id }
    }

    private func handle(_ event: VoiceEvent) {
        switch event {
        case .knockAccepted(let channelId):
            if phase == .knocking, roomId == channelId { join(channelId, letIn: true) }
        case .forceMove(let target, _):
            // An admin moved this person: the server has already taken them out of this call.
            if inCall { join(target, letIn: true) }
        default:
            if event.isEncryption { e2ee?.handle(event) }
        }
    }

    // MARK: The microphone and the speaker

    /// What the person and the moderators allow: allowed, not muted, not deafened, not muted or
    /// deafened by a moderator. Whether it reaches the encoder is the room's source gate too.
    private var sending: Bool { micAllowed && !isMuted && !isDeafened && !serverMuted && !serverDeafened }

    private func applyMicrophone() {
        guard phase == .connected, let voice else { return }
        let sending = sending
        let bitrate = Self.bitrate(for: roomId.flatMap { chat.channel($0) })
        let attempt = generation
        Task {
            do {
                try await voice.setMicrophone(enabled: sending, bitrate: bitrate)
                #if DEBUG
                if sending { probe?.microphoneOn() }
                #endif
            } catch {
                guard attempt == generation else { return }
                problem = (error as? LocalizedError)?.errorDescription ?? "Couldn't use the microphone: \(error.localizedDescription)"
            }
        }
    }

    private func applyDeafen(announce: Bool) {
        guard let voice else { return }
        voice.deafened = isDeafened || serverDeafened
        media.setDeafened(isDeafened || serverDeafened)
        let mine = isDeafened
        if announce { Task { await voice.announceDeafen(mine) } }
    }

    private func setModeration(muted: Bool, deafened: Bool) {
        guard muted != serverMuted || deafened != serverDeafened else { return }
        let deafenChanged = deafened != serverDeafened
        serverMuted = muted
        serverDeafened = deafened
        applyMicrophone()
        if deafenChanged { applyDeafen(announce: false) }
    }

    /// What to say when LiveKit ends the call. The server takes people out of LiveKit when they
    /// leave, are moved or removed, or drop for longer than the grace (crate::voice_access), and
    /// deletes a channel's rooms with it.
    static func whyItEnded(_ error: LiveKitError?) -> String {
        switch error?.type {
        case .participantRemoved: "You're no longer in the call."
        case .roomDeleted: "The call ended: its room is gone."
        case .duplicateIdentity: "You joined this call somewhere else."
        default: "The call dropped."
        }
    }

    /// The channel's Opus bitrate as the desktop sends it, held to what a phone's voice needs
    /// (and its data plan affords): 64 kbps when the channel names none.
    static func bitrate(for channel: Channel?) -> Int {
        min(channel?.bitrate ?? 64_000, 96_000)
    }

    private func interruptionEnded() {
        guard phase == .connected, !silentCall else { return }
        CallAudio.resume()
    }

    // MARK: Ending

    private func fail(_ attempt: Int, _ message: String) {
        guard attempt == generation else { return }
        end(announce: true)
        problem = message
    }

    private func end(announce: Bool) {
        generation += 1
        if announce, announced, let roomId { gateway.send(.voiceLeave(channelId: roomId)) }
        e2ee?.dispose()
        e2ee = nil
        let room = voice
        voice = nil
        screen = nil
        media.callEnded()
        #if DEBUG
        probe?.detach()
        #endif
        Task { await room?.disconnect() }
        let wasInCall = inCall
        phase = .idle
        roomId = nil
        joinedAt = nil
        announced = false
        encryption = nil
        faces = []
        unheard = []
        security = CallSecurityAssessment()
        unreadableHolders = []
        formerlyHidden = []
        micSourceOpen = false
        securityWatch = CallSecurityWatch()
        securityRecheck?.cancel()
        securityRecheck = nil
        if wasInCall, !silentCall { CallAudio.stop() }
        if wasInCall { onEnded?() }
    }

    // MARK: Faces

    private func refreshFaces() {
        guard let roomId, inCall else {
            faces = []
            return
        }
        // The gateway's occupants, in the order they joined (what everyone's list shows), with
        // this phone in them from the start.
        var occupants = chat.voiceStates[roomId] ?? []
        if !occupants.contains(where: { $0.userId == me.id }) {
            occupants.append(VoiceParticipant(userId: me.id, username: me.username, serverMuted: serverMuted, serverDeafened: serverDeafened))
        }
        let speaking = voice?.speaking ?? []
        let remote = voice?.remote ?? [:]
        micSourceOpen = voice?.micSourceOpen ?? false
        let sent = sending && micSourceOpen
        let connected = phase == .connected
        let next = occupants.map { person in
            let isMe = person.userId == me.id
            let live = remote[person.userId]
            return CallFace(
                id: person.userId,
                name: chat.displayName(of: person.userId),
                image: chat.image(of: person.userId),
                // From the decrypted audio of those heard, and our own as it goes out (VoiceRoom).
                talking: speaking.contains(person.userId) && (!isMe || sent),
                muted: isMe ? !sent : (person.serverMuted || person.serverDeafened || !(live?.micLive ?? false)),
                deafened: isMe ? (isDeafened || serverDeafened) : (person.serverDeafened || (live?.deafened ?? false)),
                moderated: isMe ? (serverMuted || serverDeafened) : (person.serverMuted || person.serverDeafened),
                // Announced by the gateway, not in the call's room yet, as the desktop's stage
                // says it (VoiceChannelView.tsx); this phone, until its own call connects.
                connecting: isMe ? !connected : (connected && live == nil)
            )
        }
        if next != faces { faces = next }
        unheard = Set(remote.filter { $0.value.unencrypted || $0.value.unreadable }.keys)
        let holders = Set(encryption?.roster.map(\.userId) ?? [])
        let unreadable = remote.filter { $0.value.unreadable && holders.contains($0.key) }.map(\.key).sorted()
        if unreadable != unreadableHolders { unreadableHolders = unreadable }
        refreshSecurity()
    }

    /// The roster against who the call shows (CallSecurityWatch), and the device keys to remember:
    /// only those of people shown in the call and not flagged (a hidden or duplicate holder's key
    /// must never become a known one).
    private func refreshSecurity() {
        guard let status = encryption, inCall else { return }
        let shown = Set(faces.map(\.id))
        let roster = status.epoch == nil ? [] : status.roster
        let (found, recheck) = securityWatch.update(roster: roster, shown: shown, selfId: me.id, ownFingerprint: ownFingerprint, now: Date())
        if found != security { security = found }
        let former = securityWatch.formerlyHidden
        if former != formerlyHidden { formerlyHidden = former }
        securityRecheck?.cancel()
        securityRecheck = nil
        if let recheck {
            securityRecheck = Task { [weak self] in
                guard (try? await Task.sleep(for: .seconds(max(0.05, recheck.timeIntervalSinceNow)))) != nil else { return }
                self?.refreshSecurity()
            }
        }
        let fresh = knownKeys.observe(securityWatch.recordable(roster: roster, shown: shown, selfId: me.id))
        if !fresh.isEmpty {
            newDeviceKeys = knownKeys.pending
            notifyOffScreen(fresh)
        }
    }

    /// The tests' calls make no sound and open no microphone (CallProbe).
    private var silentCall: Bool {
        #if DEBUG
        return probe != nil
        #else
        return false
        #endif
    }
}
