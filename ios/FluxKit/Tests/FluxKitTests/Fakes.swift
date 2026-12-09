import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

/// Waits until `condition` holds, a few milliseconds at a time, for at most `seconds`.
@MainActor
func eventually(_ seconds: Double = 2, _ condition: () -> Bool) async -> Bool {
    let deadline = Date().addingTimeInterval(seconds)
    while !condition() {
        if Date() > deadline { return false }
        try? await Task.sleep(for: .milliseconds(5))
    }
    return true
}

func message(_ id: String, at second: Int, from sender: String = "maya", in channel: String = "general", _ content: String? = nil) -> Message {
    let time = Date(timeIntervalSince1970: 1_796_600_000 + Double(second))
    return Message(id: id, channelId: channel, senderId: sender, content: content ?? id, createdAt: time.formatted(.iso8601))
}

// MARK: - The server, for the chat state

final class FakeService: ChatService, @unchecked Sendable {
    private let lock = NSLock()
    private var _channels: [Channel]
    private var _pages: [String: [MessagesPage]] = [:]
    private var _requests: [(channel: String, cursor: String?)] = []
    /// Holds message requests until `release()`.
    private var held: [CheckedContinuation<Void, Never>]?

    init(channels: [Channel] = FakeService.standardChannels) {
        _channels = channels
    }

    static let standardChannels = [
        Channel(id: "general", serverId: "s", name: "general", type: .text, position: 0),
        Channel(id: "projects", serverId: "s", name: "projects", type: .category, position: 1),
        Channel(id: "builds", serverId: "s", name: "builds", type: .text, parentId: "projects", position: 0),
        Channel(id: "room", serverId: "s", name: "Room 1", type: .voice, position: 2, isRoom: true),
    ]

    var requests: [(channel: String, cursor: String?)] { lock.withLock { _requests } }

    /// What `readStates` answers, and the pages `messages(after:)` answers, by the time asked after.
    var states: [ReadState] = []
    var after: [String: MessagesPage] = [:]
    private(set) var askedAfter: [String] = []

    func readStates() async throws -> [ReadState] { lock.withLock { states } }

    /// The active threads `threads` answers; `createThread` makes one named as asked (or "Thread").
    var threadList: [ChatThread] = []

    func threads(serverId: String) async throws -> [ChatThread] { lock.withLock { threadList } }

    func createThread(channelId: String, messageId: String, name: String?) async throws -> ChatThread {
        ChatThread(id: "t-\(messageId)", serverId: "s", parentChannelId: channelId, name: name ?? "Thread",
                   starterMessageId: messageId, creatorId: "me", createdAt: "2026-12-07T12:00:00Z", lastMessageAt: "2026-12-07T12:00:00Z")
    }

    func messages(channelId: String, after createdAt: String) async throws -> MessagesPage {
        lock.withLock {
            askedAfter.append(createdAt)
            return after[createdAt] ?? MessagesPage(items: [], cursor: nil, hasMore: false)
        }
    }

    /// The pages `messages` answers for a channel, one per call, the last repeating.
    func setPages(_ channel: String, _ pages: [MessagesPage]) {
        lock.withLock { _pages[channel] = pages }
    }

    func hold() { lock.withLock { held = [] } }

    func release() {
        let waiting = lock.withLock { () -> [CheckedContinuation<Void, Never>] in
            let waiting = held ?? []
            held = nil
            return waiting
        }
        for continuation in waiting { continuation.resume() }
    }

    func servers() async throws -> [Server] {
        [try JSONDecoder().decode(Server.self, from: Data(#"{"id":"s","name":"flux","ownerId":"maya","role":"member"}"#.utf8))]
    }

    func channels(serverId: String) async throws -> [Channel] { lock.withLock { _channels } }

    func members(serverId: String) async throws -> [Member] {
        [Member(userId: "maya", serverId: "s", role: "owner", username: "maya"), Member(userId: "me", serverId: "s", role: "member", username: "noah")]
    }

    func customEmojis(serverId: String) async throws -> [CustomEmoji] { [] }

    func emojiFavorites() async throws -> EmojiFavorites {
        try JSONDecoder().decode(EmojiFavorites.self, from: Data(#"{"standard":["🎉"],"customIds":[]}"#.utf8))
    }

    func messages(channelId: String, before cursor: String?) async throws -> MessagesPage {
        let mustWait = lock.withLock { () -> Bool in
            _requests.append((channelId, cursor))
            return held != nil
        }
        if mustWait {
            await withCheckedContinuation { continuation in
                let stillHeld = lock.withLock { () -> Bool in
                    guard held != nil else { return false }
                    held?.append(continuation)
                    return true
                }
                if !stillHeld { continuation.resume() }
            }
        }
        return lock.withLock {
            var pages = _pages[channelId] ?? []
            let page = pages.first ?? MessagesPage(items: [], cursor: nil, hasMore: false)
            if pages.count > 1 { pages.removeFirst() }
            _pages[channelId] = pages
            return page
        }
    }
}

@MainActor
final class FakeGateway: EventSending {
    var isConnected = true
    private(set) var sent: [ClientEvent] = []

    func send(_ event: ClientEvent) -> Bool {
        guard isConnected else { return false }
        sent.append(event)
        return true
    }
}

// MARK: - Sockets, for the gateway

final class FakeConnection: GatewayConnection, @unchecked Sendable {
    private let lock = NSLock()
    private var inbox: [Result<String, Error>] = []
    private var reader: CheckedContinuation<String, Error>?
    private var pingWaiters: [CheckedContinuation<Void, Error>] = []
    private var _sent: [String] = []
    private var _closed = false
    let answersPings: Bool

    struct Dropped: Error {}

    init(answersPings: Bool) {
        self.answersPings = answersPings
    }

    var sent: [String] { lock.withLock { _sent } }
    var closed: Bool { lock.withLock { _closed } }

    /// A frame from the server.
    func deliver(_ text: String) { push(.success(text)) }

    /// The socket drops.
    func drop() { push(.failure(Dropped())) }

    private func push(_ result: Result<String, Error>) {
        let waiting = lock.withLock { () -> CheckedContinuation<String, Error>? in
            if let reader {
                self.reader = nil
                return reader
            }
            inbox.append(result)
            return nil
        }
        waiting?.resume(with: result)
    }

    func receive() async throws -> String {
        try await withCheckedThrowingContinuation { continuation in
            let ready = lock.withLock { () -> Result<String, Error>? in
                if !inbox.isEmpty { return inbox.removeFirst() }
                if _closed { return .failure(Dropped()) }
                reader = continuation
                return nil
            }
            if let ready { continuation.resume(with: ready) }
        }
    }

    func send(_ text: String) async throws {
        try lock.withLock {
            if _closed { throw Dropped() }
            _sent.append(text)
        }
    }

    func ping() async throws {
        if answersPings { return }
        try await withCheckedThrowingContinuation { continuation in
            let closed = lock.withLock { () -> Bool in
                if _closed { return true }
                pingWaiters.append(continuation)
                return false
            }
            if closed { continuation.resume(throwing: Dropped()) }
        }
    }

    func close() {
        let (reader, pings) = lock.withLock { () -> (CheckedContinuation<String, Error>?, [CheckedContinuation<Void, Error>]) in
            _closed = true
            let waiting = (self.reader, pingWaiters)
            self.reader = nil
            pingWaiters = []
            return waiting
        }
        reader?.resume(throwing: Dropped())
        for ping in pings { ping.resume(throwing: Dropped()) }
    }
}

final class FakeTransport: GatewayTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var _connections: [FakeConnection] = []
    private var _tokens: [String] = []
    let answersPings: Bool

    init(answersPings: Bool = true) {
        self.answersPings = answersPings
    }

    var connections: [FakeConnection] { lock.withLock { _connections } }
    var tokens: [String] { lock.withLock { _tokens } }

    func open(url: URL, token: String) -> any GatewayConnection {
        let connection = FakeConnection(answersPings: answersPings)
        lock.withLock {
            _connections.append(connection)
            _tokens.append(token)
        }
        return connection
    }
}
