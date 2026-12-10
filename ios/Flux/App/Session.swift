import CryptoKit
import FluxCall
import FluxChat
import FluxDM
import FluxProtocol
import Foundation
import Network
import Observation

/// Everything that lives only while someone is signed in: their REST client, the gateway and the
/// chat state it feeds. Made at sign-in and dropped at sign-out, so nothing of one account
/// reaches the next.
@MainActor
@Observable
final class Session {
    let me: User
    let api: APIClient
    let chat: ChatStore
    /// Direct messages and the account's DM keys (FluxDM): end-to-end encrypted, as on the desktop.
    let dms: DMStore
    var keys: DMKeysModel { dms.keys }
    /// Embeds asked for links the server hasn't unfurled.
    let previews: LinkPreviews
    /// The call this phone is in, if any (Call/CallController.swift).
    @ObservationIgnored let call: CallController
    /// The desktop's sounds, as the call and the gateway give cause (Sound/SoundCues.swift).
    @ObservationIgnored let cues: SoundCues
    @ObservationIgnored let gateway: Gateway
    @ObservationIgnored private let onExpired: () -> Void
    @ObservationIgnored private var network: NWPathMonitor?
    @ObservationIgnored private var lastPath: NWPath.Status?
    @ObservationIgnored private var uploadQueues: [String: UploadQueue] = [:]
    @ObservationIgnored private var inBackground = false
    /// What was being written in each channel and thread, kept while you look elsewhere and
    /// between launches (this account's own file, deleted at sign-out).
    @ObservationIgnored let drafts: DraftStore
    @ObservationIgnored private var snapshotSave: Task<Void, Never>?

    /// The files picked for a channel's next message; they wait there while you look elsewhere.
    func uploads(for channelId: String) -> UploadQueue {
        if let queue = uploadQueues[channelId] { return queue }
        let queue = UploadQueue(api: api)
        uploadQueues[channelId] = queue
        return queue
    }

    init(signedIn: SignedIn, serverURL: URL, onExpired: @escaping () -> Void) {
        me = signedIn.user
        drafts = DraftStore(file: URL.applicationSupportDirectory.appending(path: "drafts-\(signedIn.user.id).json"))
        api = APIClient(baseURL: serverURL, token: signedIn.token)
        previews = LinkPreviews(api: api)
        let gateway = Gateway(url: api.gatewayURL, token: signedIn.token)
        let chat = ChatStore(me: signedIn.user, service: api, gateway: gateway)
        let call = CallController(me: signedIn.user, api: api, chat: chat, gateway: gateway,
                                  knownKeysFile: Self.knownKeysFile(server: serverURL, userId: signedIn.user.id))
        let user = signedIn.user
        let client = api
        let keys = DMKeysModel(user: user, api: client, memory: PhonePasswordMemory()) { changed in
            DMKeyAccount(userId: user.id, api: client, store: KeychainDMKeyStore(), device: { Session.deviceInfo(user.id) }, changed: changed)
        }
        let dms = DMStore(me: user, service: client, gateway: gateway, keys: keys)
        let cues = SoundCues(call: call, chat: chat, api: api)
        cues.dms = dms
        self.gateway = gateway
        self.chat = chat
        self.dms = dms
        self.call = call
        self.cues = cues
        self.onExpired = onExpired
        gateway.onEvent = { [weak chat, weak call, weak dms, weak cues] event in
            chat?.handle(event)
            call?.handle(event)
            dms?.handle(event)
            cues?.handle(event)
        }
        gateway.onConnected = { [weak chat, weak call, weak dms] in
            chat?.gatewayConnected()
            call?.gatewayConnected()
            // On every connection, as the desktop: the keys start again from the server.
            dms?.gatewayConnected()
        }
        // The server refused a DM sent from here (an error naming its id).
        gateway.onError = { [weak dms] message, nonce in dms?.refused(message, nonce: nonce) }
        // The vault's status answered 401: the session ended (the password changed elsewhere).
        // The phone keeps its DM keys, as the desktop does, and asks to sign in again.
        keys.onSessionEnded = onExpired
        gateway.onStateChange = { [weak chat] state in
            if state != .connected { chat?.gatewayDisconnected() }
        }
        gateway.onRefused = { [weak self] in
            Task { await self?.checkToken() }
        }
        // Read here or on another device: its notifications go.
        chat.onRead = { channelId, upTo in
            Task { await PushCenter.shared.takeBack(channelId, upTo: upTo) }
        }
        // A call that ends off screen closes the socket it kept open.
        call.onEnded = { [weak self] in
            guard let self, self.inBackground else { return }
            self.gateway.stop()
            self.chat.gatewayDisconnected()
        }
    }

    /// The device keys seen in calls by this account on this server, kept across sign-outs so a
    /// server that ends a session can't wipe them (docs/E2EE.md, "Identity"), and apart from any
    /// other account's: the next person to sign in doesn't see the last one's notices. The
    /// device-wide file of earlier builds goes to the first account to open after the update.
    private static func knownKeysFile(server: URL, userId: String) -> URL {
        let folder = URL.applicationSupportDirectory.appending(path: "call-known-keys")
        let name = SHA256.hash(data: Data("\(server.absoluteString)\n\(userId)".utf8)).prefix(16)
            .map { String(format: "%02x", $0) }.joined()
        let file = folder.appending(path: "\(name).json")
        let legacy = URL.applicationSupportDirectory.appending(path: "call-known-keys.json")
        let files = FileManager.default
        if !files.fileExists(atPath: file.path), files.fileExists(atPath: legacy.path) {
            try? files.createDirectory(at: folder, withIntermediateDirectories: true)
            try? files.moveItem(at: legacy, to: file)
        }
        return file
    }

    /// How this phone appears in the account's list of computers: "iPhone", iOS, and its call
    /// identity's fingerprint, which people also see in a call's "Who can hear this call".
    nonisolated static func deviceInfo(_ userId: String) -> DeviceInfo {
        let fingerprint = try? CallIdentity.withSeed(for: userId) { try DeviceKey.fingerprint(of: $0) }
        return DeviceInfo(name: "iPhone", platform: "iOS", fingerprint: fingerprint)
    }

    func start() {
        // What was there last time shows at once, even offline; the server's answers replace it.
        if let data = try? Data(contentsOf: snapshotFile),
           let snapshot = try? JSONDecoder().decode(ChatSnapshot.self, from: data) {
            chat.restore(snapshot)
        }
        gateway.start()
        cues.start()
        Task {
            await chat.load()
            saveSnapshotSoon()
            #if DEBUG
            // The voice interop test (ios/scripts/voicetest.sh): into a call as soon as the
            // channels are known (`-FluxJoinRoom <channel id>`).
            if let room = UserDefaults.standard.string(forKey: "FluxJoinRoom") { call.join(room) }
            #endif
        }
        watchNetwork()
    }

    /// The snapshot a little after what was read settles (a channel left, the channels loaded),
    /// so a cold start shows it even when the app never reached the background.
    func saveSnapshotSoon() {
        snapshotSave?.cancel()
        snapshotSave = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            self?.saveSnapshot(waiting: false)
        }
    }

    /// This account's own: deleted when it signs out (`forget`).
    private var snapshotFile: URL { URL.cachesDirectory.appending(path: "flux-\(me.id).json") }

    /// `waiting`: written before this returns, as going to the background needs. Otherwise it is
    /// encoded and written off the main thread: a channel's whole history took a few frames.
    func saveSnapshot(waiting: Bool = true) {
        guard let snapshot = chat.snapshot() else { return }
        let file = snapshotFile
        if waiting {
            Self.write(snapshot, to: file)
        } else {
            Task.detached(priority: .utility) { Self.write(snapshot, to: file) }
        }
    }

    private nonisolated static func write(_ snapshot: ChatSnapshot, to file: URL) {
        guard let data = try? JSONEncoder().encode(snapshot) else { return }
        try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        // For the notification extension: where each channel is, and how many are here.
        SharedDirectory(places: Dictionary(snapshot.channels.map { ($0.id, $0.name) }, uniquingKeysWith: { _, last in last }),
                        members: snapshot.members.count).save()
    }

    /// Signing out leaves nothing of the account on the phone, its DM keys included. A session the
    /// server ended (the password changed elsewhere, the phone removed) keeps the DM keys, as the
    /// desktop keeps them: signed in again, the phone still has its messages, and is the computer
    /// that moves them to a new password if no other has them.
    func forget(keepDMKeys: Bool = false) {
        keys.end()
        if !keepDMKeys { KeychainDMKeyStore.wipe() }
        drafts.forget()
        try? FileManager.default.removeItem(at: snapshotFile)
        try? FileManager.default.removeItem(at: URL.cachesDirectory.appending(path: "files"))
        SharedDirectory.clear()
        // The call identity and the device keys seen in calls stay, as on the desktop: this runs
        // when the server says the session is over, too.
    }

    func end() {
        keys.end()
        call.shutDown()
        gateway.stop()
        network?.cancel()
        network = nil
    }

    /// Back on screen: a socket that may have died meanwhile is replaced at once.
    func enteredForeground() {
        inBackground = false
        cues.onScreen = true
        if gateway.state == .stopped {
            gateway.start()
        } else if !gateway.isConnected {
            gateway.reconnectNow()
        }
        PushCenter.shared.refresh()
    }

    /// Off screen the socket is closed cleanly, so the server knows at once (and pushes from
    /// then on); catching up happens on the way back. The badge becomes the server's count. In a
    /// call it stays open: the call's encryption and its seat travel on it, and the app keeps
    /// running for the call's audio; it closes once the call ends.
    func enteredBackground() {
        inBackground = true
        cues.onScreen = false
        saveSnapshot()
        drafts.flush()
        if !call.inCall {
            gateway.stop()
            chat.gatewayDisconnected()
        }
        PushCenter.shared.leftScreen(self)
    }

    /// A socket closed before the server spoke is a bad token or no network; the session check
    /// tells them apart (it answers null for a token it no longer takes).
    private func checkToken() async {
        if case .some(.none) = try? await api.currentUser() {
            onExpired()
        }
    }

    /// A new network (Wi-Fi to cellular, back online) gets a new socket rather than a wait.
    private func watchNetwork() {
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let status = path.status
            Task { @MainActor in self?.networkChanged(status) }
        }
        monitor.start(queue: .global(qos: .utility))
        network = monitor
    }

    private func networkChanged(_ status: NWPath.Status) {
        defer { lastPath = status }
        guard status == .satisfied, lastPath != nil, lastPath != .satisfied, gateway.state != .stopped else { return }
        gateway.reconnectNow()
    }
}
