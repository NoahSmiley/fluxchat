import Foundation

/// One WebSocket to the server, as the gateway needs it. The app uses URLSession's; tests use fakes.
public protocol GatewayConnection: Sendable {
    func send(_ text: String) async throws
    func receive() async throws -> String
    /// A WebSocket ping that returns once the pong arrives, or throws once the socket is closed.
    func ping() async throws
    func close()
}

public protocol GatewayTransport: Sendable {
    func open(url: URL, token: String) -> any GatewayConnection
}

/// Waits between reconnects: doubling from `base` up to `max`, spread by `jitter` so a server
/// restart isn't met by every phone at once.
public struct Backoff: Sendable {
    public var base: Duration
    public var max: Duration
    public var jitter: Double

    public init(base: Duration = .milliseconds(500), max: Duration = .seconds(30), jitter: Double = 0.2) {
        self.base = base
        self.max = max
        self.jitter = jitter
    }

    public func delay(attempt: Int) -> Duration {
        let doubled = Swift.min(base.seconds * Double(1 << Swift.min(attempt, 20)), max.seconds)
        return .seconds(Swift.max(0, doubled * (1 + jitter * Double.random(in: -1...1))))
    }
}

extension Duration {
    var seconds: Double {
        Double(components.seconds) + Double(components.attoseconds) / 1e18
    }
}

/// The gateway (`/gateway`): one socket, kept open. The token goes in `Authorization`, not the
/// address, so it stays out of logs. The server never answers the app-level `ping`, and phone
/// networks drop sockets without a word, so a WebSocket ping goes out every `pingInterval` and a
/// pong must come back within `pingTimeout`. A dropped socket is replaced after a backoff, or at
/// once when asked (the network changed, the app came back to the screen).
@MainActor
public final class Gateway {
    public enum State: Sendable, Equatable {
        case stopped
        case connecting
        case connected
        /// Waiting to try again.
        case retrying
    }

    public private(set) var state: State = .stopped {
        didSet { if state != oldValue { onStateChange?(state) } }
    }

    public var onEvent: ((ServerEvent) -> Void)?
    public var onStateChange: ((State) -> Void)?
    /// Each socket the server has answered. Subscriptions belong to the socket, so this is where
    /// the app makes them again.
    public var onConnected: (() -> Void)?
    /// A socket closed before the server said anything, which is how a bad or expired token looks
    /// (the server takes the upgrade, then closes it). A network failure looks the same.
    public var onRefused: (() -> Void)?
    /// Every `error` frame, after its `.error` event, with the nonce it carries: the id of the
    /// send it refuses, when it answers one (the desktop says which DM wasn't sent by it).
    public var onError: (@MainActor (_ message: String, _ nonce: String?) -> Void)?

    public var isConnected: Bool { state == .connected }

    private let url: URL
    private let token: String
    private let transport: any GatewayTransport
    private let backoff: Backoff
    private let pingInterval: Duration
    private let pingTimeout: Duration

    private var connection: (any GatewayConnection)?
    private var outbox: AsyncStream<String>.Continuation?
    private var tasks: [Task<Void, Never>] = []
    private var retryTask: Task<Void, Never>?
    private var attempt = 0
    /// Which socket is current; work for an older one is dropped.
    private var generation = 0

    public init(
        url: URL,
        token: String,
        transport: any GatewayTransport = URLSessionGatewayTransport(),
        backoff: Backoff = Backoff(),
        pingInterval: Duration = .seconds(20),
        pingTimeout: Duration = .seconds(10)
    ) {
        self.url = url
        self.token = token
        self.transport = transport
        self.backoff = backoff
        self.pingInterval = pingInterval
        self.pingTimeout = pingTimeout
    }

    public func start() {
        guard state == .stopped else { return }
        open()
    }

    /// Closes the socket for good: nothing reconnects until `start`.
    public func stop() {
        state = .stopped
        retryTask?.cancel()
        retryTask = nil
        attempt = 0
        tearDown()
    }

    /// A new socket now, without waiting out a backoff or a socket that may be dead.
    public func reconnectNow() {
        guard state != .stopped else { return }
        retryTask?.cancel()
        retryTask = nil
        attempt = 0
        tearDown()
        open()
    }

    /// Queues an event on the open socket, in order. False when no socket is open; the event is
    /// not kept for later.
    @discardableResult
    public func send(_ event: ClientEvent) -> Bool {
        guard state == .connected, let outbox, let text = try? event.json() else { return false }
        outbox.yield(text)
        return true
    }

    private func open() {
        generation += 1
        let id = generation
        state = .connecting
        let connection = transport.open(url: url, token: token)
        self.connection = connection
        let (stream, continuation) = AsyncStream<String>.makeStream()
        outbox = continuation
        tasks = [
            Task { [weak self] in await self?.read(connection, id: id) },
            Task { [weak self] in await self?.write(stream, to: connection, id: id) },
        ]
    }

    private func read(_ connection: any GatewayConnection, id: Int) async {
        var answered = false
        while !Task.isCancelled {
            let text: String
            do {
                text = try await connection.receive()
            } catch {
                lost(id: id, answered: answered)
                return
            }
            guard id == generation else { return }
            if !answered {
                // The server greets every socket with presence, the user's own included.
                answered = true
                attempt = 0
                state = .connected
                tasks.append(Task { [weak self] in await self?.keepAlive(connection, id: id) })
                onConnected?()
            }
            let event = ServerEvent.decode(text)
            onEvent?(event)
            if case .error(let message) = event, id == generation, let onError {
                onError(message, ServerEvent.errorNonce(text))
            }
        }
    }

    private func write(_ stream: AsyncStream<String>, to connection: any GatewayConnection, id: Int) async {
        for await text in stream {
            do {
                try await connection.send(text)
            } catch {
                lost(id: id, answered: true)
                return
            }
        }
    }

    private func keepAlive(_ connection: any GatewayConnection, id: Int) async {
        while true {
            do {
                try await Task.sleep(for: pingInterval)
            } catch {
                return
            }
            guard id == generation else { return }
            let timeout = pingTimeout
            let ponged = await withTaskGroup(of: Bool.self) { group in
                group.addTask {
                    do {
                        try await connection.ping()
                        return true
                    } catch {
                        return false
                    }
                }
                group.addTask {
                    do {
                        try await Task.sleep(for: timeout)
                    } catch {
                        return true
                    }
                    // Closing fails the ping still waiting, so the group can end.
                    connection.close()
                    return false
                }
                let first = await group.next() ?? false
                group.cancelAll()
                return first
            }
            guard id == generation else { return }
            if !ponged {
                lost(id: id, answered: true)
                return
            }
        }
    }

    private func lost(id: Int, answered: Bool) {
        guard id == generation, state != .stopped else { return }
        tearDown()
        if !answered { onRefused?() }
        state = .retrying
        let delay = backoff.delay(attempt: attempt)
        attempt += 1
        retryTask = Task { [weak self] in
            do {
                try await Task.sleep(for: delay)
            } catch {
                return
            }
            guard let self, self.state == .retrying else { return }
            self.open()
        }
    }

    private func tearDown() {
        generation += 1
        outbox?.finish()
        outbox = nil
        for task in tasks { task.cancel() }
        tasks = []
        connection?.close()
        connection = nil
    }
}

// MARK: - URLSession

public struct URLSessionGatewayTransport: GatewayTransport {
    private let session: URLSession

    public init(session: URLSession = URLSession(configuration: .default)) {
        self.session = session
    }

    public func open(url: URL, token: String) -> any GatewayConnection {
        var request = URLRequest(url: url, timeoutInterval: 15)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let task = session.webSocketTask(with: request)
        task.maximumMessageSize = 4 << 20
        task.resume()
        return URLSessionGatewayConnection(task: task)
    }
}

final class URLSessionGatewayConnection: GatewayConnection, @unchecked Sendable {
    private let task: URLSessionWebSocketTask
    private let lock = NSLock()
    private var pings: [UUID: CheckedContinuation<Void, Error>] = [:]
    private var closed = false

    init(task: URLSessionWebSocketTask) {
        self.task = task
    }

    func send(_ text: String) async throws {
        try await task.send(.string(text))
    }

    func receive() async throws -> String {
        switch try await task.receive() {
        case .string(let text): return text
        case .data(let data): return String(decoding: data, as: UTF8.self)
        @unknown default: return ""
        }
    }

    func ping() async throws {
        let id = UUID()
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            lock.lock()
            if closed {
                lock.unlock()
                continuation.resume(throwing: URLError(.cancelled))
                return
            }
            pings[id] = continuation
            lock.unlock()
            task.sendPing { [weak self] error in self?.finishPing(id, error) }
        }
    }

    private func finishPing(_ id: UUID, _ error: Error?) {
        lock.lock()
        let continuation = pings.removeValue(forKey: id)
        lock.unlock()
        if let error {
            continuation?.resume(throwing: error)
        } else {
            continuation?.resume()
        }
    }

    func close() {
        lock.lock()
        let waiting = Array(pings.values)
        pings = [:]
        closed = true
        lock.unlock()
        // A ping URLSession would never answer once the task is gone mustn't wait forever.
        for continuation in waiting { continuation.resume(throwing: URLError(.cancelled)) }
        task.cancel(with: .goingAway, reason: nil)
    }
}
