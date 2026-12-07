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
    @ObservationIgnored let gateway: Gateway
    @ObservationIgnored private let onExpired: () -> Void
    @ObservationIgnored private var network: NWPathMonitor?
    @ObservationIgnored private var lastPath: NWPath.Status?
    @ObservationIgnored private var uploadQueues: [String: UploadQueue] = [:]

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
        self.gateway = gateway
        self.chat = chat
        self.onExpired = onExpired
        gateway.onEvent = { [weak chat] in chat?.handle($0) }
        gateway.onConnected = { [weak chat] in chat?.gatewayConnected() }
        gateway.onStateChange = { [weak chat] state in
            if state != .connected { chat?.gatewayDisconnected() }
        }
        gateway.onRefused = { [weak self] in
            Task { await self?.checkToken() }
        }
    }

    func start() {
        gateway.start()
        Task { await chat.load() }
        watchNetwork()
    }

    func end() {
        gateway.stop()
        network?.cancel()
        network = nil
    }

    /// Back on screen: a socket that may have died meanwhile is replaced at once.
    func enteredForeground() {
        if gateway.state == .stopped {
            gateway.start()
        } else if !gateway.isConnected {
            gateway.reconnectNow()
        }
    }

    /// Off screen the socket is closed cleanly, so the server knows at once; catching up happens
    /// on the way back.
    func enteredBackground() {
        gateway.stop()
        chat.gatewayDisconnected()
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
