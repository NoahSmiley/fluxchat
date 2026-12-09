import Combine
import FluxChat
import FluxDM
import FluxProtocol
import Foundation

/// When the desktop's sounds play, on the phone (src/stores/voice/session.ts, controls.ts,
/// gateway-sounds.ts, src/stores/chat/events.ts):
/// - your join, with your own intro sound if you have one, once the call is up; your leave, with
///   your exit sound, when it ends (not when you move to another room);
/// - mute, unmute, deafen and undeafen as you press them;
/// - someone else joining or leaving the call you're in, with their sound, unless you're deafened;
/// - the message chime for a message that notifies you, in a channel you're not looking at, or a
///   direct message in a conversation you don't have open, while
///   the app is on screen (away, the push says it).
/// Locking and unlocking a room play where you do it. All of it goes through `Sounds`, the app's
/// own player, outside the call's audio gates. Streams' cues and soundboard clips are the room's
/// (Call/RoomCues.swift, Call/SoundboardController.swift).
@MainActor
final class SoundCues {
    private let call: CallController
    private let chat: ChatStore
    private let api: APIClient
    private var watching: AnyCancellable?
    private var phase = CallController.Phase.idle
    private var room: String?
    private var muted = false
    private var deafened = false
    /// Your own sounds, from your profile.
    private var intro: URL?
    private var exit: URL?
    /// The conversations, for the direct message chime.
    weak var dms: DMStore?
    /// On screen: the chime plays only then.
    var onScreen = true

    init(call: CallController, chat: ChatStore, api: APIClient) {
        self.call = call
        self.chat = chat
        self.api = api
        // A press changes several of these at once (deafening mutes too): taken together, once.
        watching = call.$phase.combineLatest(call.$isMuted, call.$isDeafened, call.$roomId)
            .debounce(for: .milliseconds(1), scheduler: DispatchQueue.main)
            .sink { [weak self] phase, muted, deafened, room in
                self?.callChanged(phase: phase, muted: muted, deafened: deafened, room: room)
            }
    }

    /// Your intro and exit sounds, as the server has them.
    func start() {
        Task {
            guard let me = try? await api.currentUser() else { return }
            intro = me.introSoundUrl.flatMap(soundURL)
            exit = me.exitSoundUrl.flatMap(soundURL)
        }
    }

    private func callChanged(phase: CallController.Phase, muted: Bool, deafened: Bool, room: String?) {
        defer {
            self.phase = phase
            self.muted = muted
            self.deafened = deafened
            self.room = room
        }
        let sounds = Sounds.shared
        if phase == .connected, self.phase != .connected || room != self.room {
            sounds.presence("join", sound: intro)
        } else if phase == .idle, self.phase == .connected || self.phase == .connecting {
            sounds.presence("leave", sound: exit)
        } else if phase == .connected, self.phase == .connected, room == self.room {
            if deafened != self.deafened {
                sounds.play(deafened ? .deafen : .undeafen)
            } else if muted != self.muted {
                sounds.play(muted ? .mute : .unmute)
            }
        }
    }

    func handle(_ event: ServerEvent) {
        switch event {
        case let .voice(.joinLeave(channelId, userId, _, action, soundUrl)):
            guard call.phase == .connected, call.roomId == channelId, !call.isDeafened, userId != chat.me.id else { return }
            Sounds.shared.presence(action, sound: soundUrl.flatMap(soundURL))
        case .message(let message):
            guard onScreen, chat.openChannel != message.channelId, chat.chimes(for: message) else { return }
            Sounds.shared.play(.message)
        case .dm(.message(let message)):
            // As the desktop's DM events: anyone else's message, unless that conversation is
            // open, and not in do not disturb.
            guard onScreen, message.senderId != chat.me.id, chat.myStatus != "dnd",
                  dms?.openId != message.dmChannelId else { return }
            Sounds.shared.play(.message)
        default:
            break
        }
    }

    /// A sound's path as the server gives it ("/files/<id>/<name>"), under its /api.
    private func soundURL(_ path: String) -> URL? {
        URL(string: api.baseURL.absoluteString.trimmingSuffix("/") + "/api" + path)
    }
}

private extension String {
    func trimmingSuffix(_ suffix: String) -> String {
        hasSuffix(suffix) ? String(dropLast(suffix.count)) : self
    }
}
