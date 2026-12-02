import Foundation
import OSLog

/// The gateway connection. Authenticates with the session token, sends a heartbeat, reconnects
/// with exponential backoff, and hands every decoded server event to `onEvent`.
@MainActor
final class FluxWebSocket {
    var onEvent: ((WSServerEvent) -> Void)?
    /// Called when a (re)connection is confirmed by the server's first frame. Channel
    /// subscriptions belong to the old socket on the server, so this is where they are restored.
    var onConnect: (() -> Void)?

    private var token: String?
    private var task: URLSessionWebSocketTask?
    private var receiveTask: Task<Void, Never>?
    private var heartbeatTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var reconnectAttempt = 0

    /// Not `waitsForConnectivity`: with it, a refused connection (server restarting) parks the
    /// task in "waiting to connect" indefinitely instead of failing, and the backoff never retries.
    private let session = URLSession(configuration: .default)

    func connect(token: String) {
        guard task == nil else { return }
        guard let url = URL(string: "\(Config.gatewayURL)?token=\(token.percentEncodedComponent)") else {
            Logger.gateway.error("Invalid gateway URL")
            return
        }
        self.token = token

        var request = URLRequest(url: url)
        request.timeoutInterval = 10
        let task = session.webSocketTask(with: request)
        // Profile and member events carry avatars as data URLs; the server accepts uploads up to
        // 10 MB, so the 1 MB default would drop the connection on a large one.
        task.maximumMessageSize = 16 * 1024 * 1024
        self.task = task
        task.resume()

        receiveTask = Task { [weak self] in await self?.receive(from: task) }
        heartbeatTask = Task { [weak self] in await self?.sendHeartbeats() }
    }

    /// Closes the connection for good; no reconnect follows.
    func disconnect() {
        token = nil
        reconnectTask?.cancel()
        reconnectTask = nil
        closeSocket()
    }

    func send(_ event: WSClientEvent) {
        guard let task else { return }
        let data: Data
        do {
            data = try JSONEncoder().encode(event)
        } catch {
            Logger.gateway.error("Encoding an event failed: \(error.localizedDescription, privacy: .public)")
            return
        }
        task.send(.string(String(decoding: data, as: UTF8.self))) { error in
            if let error {
                Logger.gateway.error("Send failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    private func receive(from task: URLSessionWebSocketTask) async {
        var isFirstFrame = true
        while !Task.isCancelled {
            let message: URLSessionWebSocketTask.Message
            do {
                message = try await task.receive()
            } catch {
                guard !Task.isCancelled else { return }
                Logger.gateway.error("Connection lost: \(error.localizedDescription, privacy: .public)")
                connectionLost()
                return
            }

            if isFirstFrame {
                isFirstFrame = false
                reconnectAttempt = 0
                onConnect?()
            }
            dispatch(message)
        }
    }

    private func dispatch(_ message: URLSessionWebSocketTask.Message) {
        let data: Data
        switch message {
        case .string(let text): data = Data(text.utf8)
        case .data(let bytes): data = bytes
        @unknown default: return
        }

        let event: WSServerEvent
        do {
            event = try JSONDecoder().decode(WSServerEvent.self, from: data)
        } catch {
            Logger.gateway.error("Undecodable event: \(String(describing: error), privacy: .public)")
            return
        }
        onEvent?(event)
    }

    private func sendHeartbeats() async {
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(Config.wsHeartbeatInterval))
            guard !Task.isCancelled else { return }
            send(.ping)
        }
    }

    private func connectionLost() {
        closeSocket()
        guard let token else { return }

        let delay = min(
            Config.wsReconnectBaseDelay * pow(2, Double(reconnectAttempt)),
            Config.wsReconnectMaxDelay
        )
        reconnectAttempt += 1
        Logger.gateway.info("Reconnecting in \(delay)s (attempt \(self.reconnectAttempt))")

        reconnectTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled else { return }
            self?.connect(token: token)
        }
    }

    private func closeSocket() {
        receiveTask?.cancel()
        receiveTask = nil
        heartbeatTask?.cancel()
        heartbeatTask = nil
        task?.cancel(with: .goingAway, reason: nil)
        task = nil
    }
}
