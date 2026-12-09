import FluxChat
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
    /// Embeds asked for links the server hasn't unfurled.
    let previews: LinkPreviews
    /// The call this phone is in, if any (Call/CallController.swift).
    @ObservationIgnored let call: CallController
    @ObservationIgnored let gateway: Gateway
    @ObservationIgnored private let onExpired: () -> Void
    @ObservationIgnored private var network: NWPathMonitor?
    @ObservationIgnored private var lastPath: NWPath.Status?
    @ObservationIgnored private var uploadQueues: [String: UploadQueue] = [:]
    @ObservationIgnored private var inBackground = false
    /// What was being written in each channel and thread, kept while you look elsewhere.
    @ObservationIgnored var drafts: [String: String] = [:]

    /// The files picked for a channel's next message; they wait there while you look elsewhere.
    func uploads(for channelId: String) -> UploadQueue {
        if let queue = uploadQueues[channelId] { return queue }
        let queue = UploadQueue(api: api)
        uploadQueues[channelId] = queue
        return queue
    }

    init(signedIn: SignedIn, serverURL: URL, onExpired: @escaping () -> Void) {
        me = signedIn.user
        api = APIClient(baseURL: serverURL, token: signedIn.token)
        previews = LinkPreviews(api: api)
        let gateway = Gateway(url: api.gatewayURL, token: signedIn.token)
        let chat = ChatStore(me: signedIn.user, service: api, gateway: gateway)
        let call = CallController(me: signedIn.user, api: api, chat: chat, gateway: gateway,
                                  knownKeysFile: Self.knownKeysFile)
        self.gateway = gateway
        self.chat = chat
        self.call = call
        self.onExpired = onExpired
        gateway.onEvent = { [weak chat, weak call] event in
            chat?.handle(event)
            call?.handle(event)
        }
        gateway.onConnected = { [weak chat, weak call] in
            chat?.gatewayConnected()
            call?.gatewayConnected()
        }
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

    /// The device keys seen in calls: the device's record, as the desktop's, kept across
    /// sign-outs so a server that ends a session can't wipe it (docs/E2EE.md, "Identity").
    private static let knownKeysFile = URL.applicationSupportDirectory.appending(path: "call-known-keys.json")

    func start() {
        // What was there last time shows at once, even offline; the server's answers replace it.
        if let data = try? Data(contentsOf: snapshotFile),
           let snapshot = try? JSONDecoder().decode(ChatSnapshot.self, from: data) {
            chat.restore(snapshot)
        }
        gateway.start()
        Task {
            await chat.load()
            #if DEBUG
            // The voice interop test (ios/scripts/voicetest.sh): into a call as soon as the
            // channels are known (`-FluxJoinRoom <channel id>`).
            if let room = UserDefaults.standard.string(forKey: "FluxJoinRoom") { call.join(room) }
            #endif
        }
        watchNetwork()
    }

    /// This account's own: deleted when it signs out (`forget`).
    private var snapshotFile: URL { URL.cachesDirectory.appending(path: "flux-\(me.id).json") }

    func saveSnapshot() {
        guard let snapshot = chat.snapshot(), let data = try? JSONEncoder().encode(snapshot) else { return }
        try? data.write(to: snapshotFile, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        // For the notification extension: where each channel is, and how many are here.
        SharedDirectory(places: Dictionary(snapshot.channels.map { ($0.id, $0.name) }, uniquingKeysWith: { _, last in last }),
                        members: snapshot.members.count).save()
    }

    /// Signing out leaves nothing of the account on the phone.
    func forget() {
        try? FileManager.default.removeItem(at: snapshotFile)
        try? FileManager.default.removeItem(at: URL.cachesDirectory.appending(path: "files"))
        SharedDirectory.clear()
        // The call identity and the device keys seen in calls stay, as on the desktop: this runs
        // when the server says the session is over, too.
    }

    func end() {
        call.shutDown()
        gateway.stop()
        network?.cancel()
        network = nil
    }

    /// Back on screen: a socket that may have died meanwhile is replaced at once.
    func enteredForeground() {
        inBackground = false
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
        saveSnapshot()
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
