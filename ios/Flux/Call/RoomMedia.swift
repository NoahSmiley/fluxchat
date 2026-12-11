import Combine
import FluxCall
import FluxChat
import FluxProtocol
import Foundation
import LiveKit

/// Where a call's frame keys go: `voice` keys to the voice room's provider, `screen` keys to the
/// screen room's, each member's under both of their screen identities (docs/E2EE.md).
final class CallKeySink: FrameKeySink, @unchecked Sendable {
    private let voice: FrameKeySink
    private let screen: ScreenRoomKeys

    init(voice: FrameKeySink, screen: ScreenRoomKeys) {
        self.voice = voice
        self.screen = screen
    }

    func setRemoteKey(_ purpose: FramePurpose, identity: String, index: Int32, key: Data) async {
        switch purpose {
        case .voice: await voice.setRemoteKey(.voice, identity: identity, index: index, key: key)
        case .screen: await screen.setMemberKey(identity, index: index, key: key)
        }
    }

    func setOwnKey(_ purpose: FramePurpose, index: Int32, key: Data) {
        // The phone never shares its screen: its own screen key sends nothing.
        if purpose == .voice { voice.setOwnKey(.voice, index: index, key: key) }
    }

    func retain(indices: Set<Int32>, members: Set<String>) {
        voice.retain(indices: indices, members: members)
        screen.retain(indices: indices, members: members)
    }

    func stopSending() {
        voice.stopSending()
    }
}

/// What a call holds besides its voices (docs/ARCHITECTURE.md, "Calls"): the screen room's
/// streams, the room's music and its soundboard, and which of them is open on screen. One per
/// signed-in session; a call fills it and its end empties it.
@MainActor
final class RoomMedia: ObservableObject {
    /// The call views the room's sheet opens to, as the desktop's call tabs (CallHeader.tsx).
    enum Panel: String, Identifiable, CaseIterable {
        case voice, streams, music, sounds
        var id: String { rawValue }
        var title: String {
            switch self {
            case .voice: "Voice"
            case .streams: "Streams"
            case .music: "Music"
            case .sounds: "Sounds"
            }
        }
    }

    @Published private(set) var screen: ScreenRoom?
    /// Who is streaming (the screen room's, here so views that watch this see it change).
    @Published private(set) var sharers: [StreamSharer] = []
    let music: RoomMusicController
    let sounds: SoundboardController
    /// The watched stream in the system's floating window.
    let pip = StreamPictureInPicture()
    #if DEBUG
    /// The viewer's size as laid out, for the interop test.
    var viewerSize: CGSize = .zero
    #endif
    /// The sheet open over the app, at its tab.
    @Published var panel: Panel?
    /// Whose stream fills the screen.
    @Published var viewing: String?
    /// Whose stream the stage shows, picked with their screen mark (the desktop's pin); the first
    /// sharer's when nobody was picked or the one picked stopped.
    @Published var staged: String?
    /// The stream the stage is showing now: it holds the watch while the Voice tab is on screen.
    @Published private(set) var onStage: String?
    /// The call's room, while there is a call.
    @Published private(set) var roomId: String?

    let me: User
    let api: APIClient
    let chat: ChatStore
    private var sharerWatch: AnyCancellable?

    init(me: User, api: APIClient, chat: ChatStore, gateway: Gateway) {
        self.me = me
        self.api = api
        self.chat = chat
        music = RoomMusicController(me: me, api: api, chat: chat)
        sounds = SoundboardController(api: api, chat: chat, gateway: gateway)
        pip.onRestore = { [weak self] in
            guard let self, let member = self.screen?.watched?.member else { return }
            self.viewing = member
        }
        pip.onClose = { [weak self] in
            guard let self, self.viewing == nil else { return }
            self.pip.use(nil)
            // The stage on screen keeps showing it.
            if let member = self.onStage, self.screen?.watched?.member == member { return }
            self.screen?.stopWatching()
        }
    }

    /// The call connected: the screen room joins beside it, the room's music plays for this phone
    /// and its soundboard opens to it.
    func callStarted(roomId: String, token: VoiceToken, screen: ScreenRoom) {
        self.roomId = roomId
        self.screen = screen
        sharerWatch = screen.$sharers.sink { [weak self] sharers in self?.sharers = sharers }
        music.attach(roomId)
        sounds.attach(roomId)
        if let url = token.screenUrl, let screenToken = token.screenToken {
            Task {
                do {
                    try await screen.connect(url: url, token: screenToken)
                } catch {
                    // Voice goes on without screen shares, as on the desktop.
                    print("[streams] the screen room didn't connect: \(error)")
                }
            }
        }
    }

    func callEnded() {
        let screen = screen
        pip.use(nil)
        self.screen = nil
        sharerWatch = nil
        sharers = []
        roomId = nil
        viewing = nil
        staged = nil
        onStage = nil
        panel = nil
        music.detach()
        sounds.detach()
        Task { await screen?.disconnect() }
    }

    /// The call group's members, from its encryption: only their streams are shown, and only
    /// while they are members.
    func setMembers(_ members: Set<String>) {
        screen?.setMembers(members)
    }

    func setDeafened(_ deafened: Bool) {
        screen?.setDeafened(deafened)
        music.setDeafened(deafened)
        sounds.deafened = deafened
    }

    func handle(_ event: RoomEvent) {
        guard event.channelId == roomId else { return }
        switch event {
        case .musicState(_, let state): music.apply(state)
        case let .soundboardPlay(_, _, attachmentId, filename, volume, username):
            sounds.heard(attachmentId: attachmentId, filename: filename, volume: volume, by: username)
            // A sound stops the waiting-room loop on the desktop; the phone has none.
        }
    }

    /// The stream the stage would show: the one picked, while they share, else the first.
    var stageStream: String? {
        if let staged, sharers.contains(where: { $0.id == staged }) { return staged }
        return sharers.first?.id
    }

    /// The Voice tab shows `member`'s stream on the stage: it's watched (subscribed to and drawn)
    /// for as long as the stage shows it.
    func showOnStage(_ member: String) {
        onStage = member
        if screen?.watched?.member != member { screen?.watch(member) }
    }

    /// The stage is off screen (another tab, the sheet closed): its stream stops being watched,
    /// unless it went full screen or floats.
    func leaveStage() {
        guard let member = onStage else { return }
        // Covered by its own stream full screen (a cover hides what's under it): the stage still
        // holds it, and shows it again when the viewer closes.
        if viewing == member { return }
        onStage = nil
        guard viewing == nil, !pip.active, screen?.watched?.member == member else { return }
        screen?.stopWatching()
        pip.use(nil)
    }

    /// The stage's stream full screen, over the room's sheet (the phone's theatre mode); closing
    /// it goes back to the stage.
    func viewStage() {
        guard let member = onStage, screen?.watched?.member == member else { return }
        pip.use(screen?.renderer?.layer)
        viewing = member
    }

    /// Opens `member`'s stream full screen, once a sheet in front has gone (`after`).
    func watch(_ member: String, after delay: Duration = .zero) {
        let fromSheet = panel != nil
        // The stage hands its watch over: the sheet closing doesn't stop this one.
        onStage = nil
        panel = nil
        screen?.watch(member)
        pip.use(screen?.renderer?.layer)
        guard fromSheet || delay > .zero else {
            viewing = member
            return
        }
        Task {
            try? await Task.sleep(for: max(delay, .milliseconds(450)))
            if self.screen?.watched?.member == member { self.viewing = member }
        }
    }

    /// The viewer closes: watching ends, unless the stream floats on in picture in picture or the
    /// stage under the viewer shows it.
    func closeViewer() {
        // Once: the cover's own dismissal asks again after the close button.
        guard let member = viewing else { return }
        viewing = nil
        guard !pip.active else { return }
        pip.use(nil)
        if onStage == member { return }
        screen?.stopWatching()
    }

    /// Picture in picture: the stream floats, and the viewer closes behind it.
    func float() {
        pip.start()
    }
}
