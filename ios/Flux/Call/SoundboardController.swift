import AVFoundation
import FluxCall
import FluxChat
import FluxProtocol
import Foundation

/// The community's soundboard in a call (src/components/music/SoundboardPanel.tsx,
/// src/stores/voice/gateway-sounds.ts): a tap plays a sound for everyone in the room (the gateway's
/// `play_sound`, which the server sends on to the room as `soundboard_play`), and a sound someone
/// plays is heard here at its own volume times this listener's, unless deafened. Adding and editing
/// sounds is the desktop's (Server settings, Soundboard).
@MainActor
final class SoundboardController: ObservableObject {
    static let volumeKey = "soundboard-master-volume"

    @Published private(set) var sounds: [SoundboardSound] = []
    @Published private(set) var loading = false
    @Published private(set) var failed = false
    /// This listener's volume for every sound, 0 to 1.
    @Published var masterVolume: Double {
        didSet { UserDefaults.standard.set(masterVolume, forKey: Self.volumeKey) }
    }
    var deafened = false
    /// The sounds heard, newest last, for the interop test.
    private(set) var heardLog: [[String: Any]] = []

    private let api: APIClient
    private let chat: ChatStore
    private let gateway: Gateway
    private var channelId: String?
    /// The clips playing: kept until they end.
    private var playing: [AVPlayer] = []

    init(api: APIClient, chat: ChatStore, gateway: Gateway) {
        self.api = api
        self.chat = chat
        self.gateway = gateway
        let stored = UserDefaults.standard.object(forKey: Self.volumeKey) as? Double
        masterVolume = stored.map { min(max($0, 0), 1) } ?? 1
    }

    func attach(_ channelId: String) {
        self.channelId = channelId
        heardLog = []
    }

    func detach() {
        channelId = nil
        for player in playing { player.pause() }
        playing = []
    }

    func load() async {
        guard let community = chat.community else { return }
        loading = sounds.isEmpty
        failed = false
        defer { loading = false }
        do {
            sounds = try await api.soundboard(serverId: community.id)
        } catch {
            failed = sounds.isEmpty
        }
    }

    /// Favorites, your own, then everyone else's by who added them.
    var groups: [SoundboardGroup] {
        let names = Dictionary(chat.members.values.map { ($0.userId, chat.displayName(of: $0.userId)) }, uniquingKeysWith: { a, _ in a })
        return SoundboardGroups.group(sounds, myUsername: chat.members[chat.me.id]?.username ?? chat.me.username, names: names)
    }

    /// Plays `sound` for everyone in the room.
    func play(_ sound: SoundboardSound) {
        guard let channelId else { return }
        _ = gateway.send(.playSound(channelId: channelId, soundId: sound.id))
    }

    /// Plays it for this listener alone.
    func preview(_ sound: SoundboardSound) {
        clip(api.soundURL(attachmentId: sound.audioAttachmentId, filename: sound.audioFilename), volume: sound.volume * masterVolume)
    }

    func toggleFavorite(_ sound: SoundboardSound) {
        guard let community = chat.community, let index = sounds.firstIndex(where: { $0.id == sound.id }) else { return }
        let favorite = !sound.favorited
        sounds[index].favorited = favorite
        Task {
            do {
                try await api.setSoundFavorite(serverId: community.id, soundId: sound.id, favorite: favorite)
            } catch {
                if let index = sounds.firstIndex(where: { $0.id == sound.id }) { sounds[index].favorited = !favorite }
            }
        }
    }

    /// Someone in the room played a sound.
    func heard(attachmentId: String, filename: String, volume: Double, by username: String) {
        heardLog = Array((heardLog + [["file": filename, "by": username, "deafened": deafened]]).suffix(20))
        guard !deafened else { return }
        clip(api.soundURL(attachmentId: attachmentId, filename: filename), volume: volume * masterVolume)
    }

    private func clip(_ url: URL, volume: Double) {
        let player = AVPlayer(url: url)
        // Tests and screenshots make no sound (`-FluxSilent`).
        player.volume = AppConfig.silent ? 0 : Float(min(max(volume, 0), 1))
        playing.append(player)
        NotificationCenter.default.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: player.currentItem, queue: .main) { [weak self, weak player] _ in
            MainActor.assumeIsolated {
                self?.playing.removeAll { $0 === player }
            }
        }
        player.play()
    }
}
