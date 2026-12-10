import CryptoKit
import Foundation
@testable import FluxDM
@testable import FluxProtocol

// The server's DM key rules (crates/server/src/routes/keys.rs, ws/handler/dm.rs) in memory, for
// tests that run several computers against one server: src/lib/dm-keys/__tests__/fake-server.ts,
// rule for rule and name for name. crates/server/tests/dm_keys_test.rs holds the real server to
// the same rules. `legacy` answers as a server from before key backups.
//
// Where Swift isn't JavaScript:
// - The desktop's page runs one thing at a time; here the accounts are actors on many threads. All
//   of the server's state sits behind one lock, and each route does its checks and its writes in one
//   go (the desktop's put works its awaits out before the version check for the same reason: the
//   real server does both in one transaction).
// - The clock (`tick`) is the server's own, from 2026-12-06T12:00:00Z, a second a step. The
//   desktop's is the test file's module's (vitest gives each file its own); Swift Testing runs every
//   suite in one process, often at once, so each server keeps its own.
// - `settle()` also waits for the serial work of the accounts the computers signed in with (see
//   there): the phone's account starts some of that work in a Task where the desktop's enqueues it
//   at once.

/// What a fake refuses with, as the desktop's fakes `throw new Error(...)`.
struct FakeError: Error, Equatable, CustomStringConvertible, LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var description: String { message }
    var errorDescription: String? { message }
}

final class FakeServer: @unchecked Sendable {
    /// What the gateway sends about DM keys.
    enum Event: Sendable, Equatable {
        case dmKeyChanged(userId: String)
        case dmKeyBackupChanged(version: Int)
        case dmKeyShare(dmChannelId: String)

        /// The event's `type` on the gateway.
        var type: String {
            switch self {
            case .dmKeyChanged: "dm_key_changed"
            case .dmKeyBackupChanged: "dm_key_backup_changed"
            case .dmKeyShare: "dm_key_share"
            }
        }
    }

    typealias Handler = @Sendable (Event) async -> Void

    /// When a key was first and last seen for its user.
    struct Seen: Sendable, Equatable {
        var firstSeen: String
        var lastSeen: String
    }

    /// One user's rows (fake-server.ts User), as a value: what a database backup holds.
    struct UserRecord: Sendable, Equatable {
        var current: String?
        var history: [String: Seen] = [:]
        var backups: [KeyBackup] = []
        var devices: [String: DeviceSeen] = [:]
        var removedDevices: Set<String> = []
        /// Each computer's signing key, from the first session that claimed its id with it.
        var signingKeys: [String: String] = [:]
        /// Each version's writeVerifier, by version.
        var verifiers: [Int: String] = [:]
    }

    /// One user's rows, live: reading a field reads the server's, setting one sets it, as the
    /// desktop's tests change `server.user(id)` in place (`user.backups = user.backups.filter(...)`).
    final class User: @unchecked Sendable {
        let server: FakeServer
        let id: String

        fileprivate init(_ server: FakeServer, _ id: String) {
            self.server = server
            self.id = id
        }

        /// Every field at once (Object.assign(server.user(id), saved) is `record = saved`).
        var record: UserRecord {
            get { server.locked { $0.ensure(id); return $0.users[id]! } }
            set { server.locked { $0.users[id] = newValue } }
        }

        private func field<T>(_ path: WritableKeyPath<UserRecord, T>) -> T {
            server.locked { $0.ensure(id); return $0.users[id]![keyPath: path] }
        }

        private func set<T>(_ path: WritableKeyPath<UserRecord, T>, _ value: T) {
            server.locked { $0.ensure(id); $0.users[id]![keyPath: path] = value }
        }

        var current: String? { get { field(\.current) } set { set(\.current, newValue) } }
        var history: [String: Seen] { get { field(\.history) } set { set(\.history, newValue) } }
        var backups: [KeyBackup] { get { field(\.backups) } set { set(\.backups, newValue) } }
        var devices: [String: DeviceSeen] { get { field(\.devices) } set { set(\.devices, newValue) } }
        var removedDevices: Set<String> { get { field(\.removedDevices) } set { set(\.removedDevices, newValue) } }
        var signingKeys: [String: String] { get { field(\.signingKeys) } set { set(\.signingKeys, newValue) } }
        var verifiers: [Int: String] { get { field(\.verifiers) } set { set(\.verifiers, newValue) } }
    }

    /// A re-share as the server keeps it (KeyShare & { dmChannelId, recipientId }).
    struct Share: Sendable, Equatable {
        var id: String
        var dmChannelId: String
        var senderId: String
        var recipientId: String
        var data: String
        var createdAt: String
        /// Which push it was: the desktop's array tells two shares apart by object, ids can repeat.
        fileprivate var serial: Int

        var keyShare: KeyShare { KeyShare(id: id, senderId: senderId, data: data, createdAt: createdAt) }
    }

    /// A version as inject() takes it: a KeyBackup without its number and time.
    struct Version: Sendable, Equatable {
        var publicKey: String
        var sealedKey: String
        var deviceKeys: [String: String]
        var data: String
        var writer: String?
        var signature: String?
    }

    /// The sessions, and which computer each said it is, as saveSessions() saves them.
    struct SavedSessions: Sendable, Equatable {
        var sessions: [String: String]
        var devices: [String: String]
    }

    // keys.rs's limits.
    static let maxHistory = 256
    static let keptVersions = 8
    static let keptEarlierSeals = 8
    static let keptShares = 16

    fileprivate struct Grant {
        var userId: String
        var change: KeyChange?
    }

    fileprivate struct State {
        var users: [String: UserRecord] = [:]
        var dms: [String: [String]] = [:]
        var messages: [DirectMessage] = []
        var shares: [Share] = []
        var sharesMade = 0
        var listeners: [String: [(id: Int, handler: Handler)]] = [:]
        var listenersMade = 0
        var pending: [Task<Void, Never>] = []
        var held: [CheckedContinuation<Void, Never>]?
        var holding: String?
        var calls: [String] = []
        var conflicts = 0
        var grants: [String: Grant] = [:]
        var grantsMade = 0
        var sessions: [String: String] = [:]
        var sessionDevice: [String: String] = [:]
        var inFlight: [Int: Task<Void, Never>] = [:]
        var callsMade = 0
        var requireSetupApproval = false
        var realPrune = false
        var legacy: Bool
        var dropped = 0
        var refusedNotes = 0
        var clock: Double
        var watched: [DMKeyAccount] = []
        var queuesSeen: [ObjectIdentifier: Task<Void, Never>] = [:]

        init(legacy: Bool) {
            self.legacy = legacy
            clock = JS.parseDate("2026-12-06T12:00:00Z")!
        }

        mutating func tick() -> String {
            clock += 1000
            return JS.isoString(ms: clock)
        }

        mutating func ensure(_ id: String) {
            if users[id] == nil { users[id] = UserRecord() }
        }

        /// `this.user(id)`: the record, made if there is none.
        mutating func user(_ id: String) -> UserRecord {
            ensure(id)
            return users[id]!
        }

        mutating func emit(_ userId: String, _ event: Event) {
            for listener in listeners[userId] ?? [] {
                let handler = listener.handler
                pending.append(Task { await handler(event) })
            }
        }

        func partners(_ userId: String) -> [String] {
            dms.values.filter { $0.contains(userId) }.map { $0[0] == userId ? $0[1] : $0[0] }.filter { $0 != userId }
        }

        mutating func record(_ userId: String, _ key: String) {
            ensure(userId)
            let now = tick()
            let known = users[userId]!.history[key]
            users[userId]!.history[key] = Seen(firstSeen: known?.firstSeen ?? now, lastSeen: now)
        }

        /// Most recently seen first.
        static func byLastSeen(_ history: [String: Seen]) -> [String] {
            history.sorted { $0.value.lastSeen > $1.value.lastSeen }.map(\.key)
        }

        /// The most recently seen maxHistory keys, and the current one.
        mutating func trimHistory(_ userId: String) {
            let user = self.user(userId)
            let keep = Set(Self.byLastSeen(user.history).prefix(FakeServer.maxHistory))
            for key in user.history.keys where !keep.contains(key) && key != user.current { users[userId]!.history[key] = nil }
        }

        /// The newest keptVersions, and the newest version of up to keptEarlierSeals older sealed keys.
        mutating func pruneVersions(_ userId: String) {
            let user = self.user(userId)
            let newest = Array(user.backups.suffix(FakeServer.keptVersions))
            let recent = Set(newest.map(\.sealedKey))
            var earlier: [String: KeyBackup] = [:]
            for b in user.backups.dropLast(FakeServer.keptVersions) where !recent.contains(b.sealedKey) { earlier[b.sealedKey] = b }
            var kept = Array(earlier.values.sorted { $0.version > $1.version }.prefix(FakeServer.keptEarlierSeals))
            if realPrune {
                var writers: [String: KeyBackup] = [:]
                for b in user.backups {
                    if let writer = b.writer, !writer.isEmpty, user.devices[writer] != nil { writers[writer] = b }
                }
                for b in writers.values where !newest.contains(b) && !kept.contains(b) { kept.append(b) }
            }
            users[userId]!.backups = kept.sorted { $0.version < $1.version } + newest
        }

        mutating func setCurrent(_ userId: String, _ key: String, _ firstBackup: Bool = false) {
            let previous = user(userId).current
            users[userId]!.current = key
            if firstBackup || previous != key {
                for partner in partners(userId) { emit(partner, .dmKeyChanged(userId: userId)) }
            }
        }

        mutating func sendDm(_ senderId: String, _ dmChannelId: String, _ ciphertext: String, _ mlsEpoch: Int, _ oldApp: Bool,
                             _ id: String?) throws -> DirectMessage? {
            guard let pair = dms[dmChannelId], pair.contains(senderId) else { throw FakeError("not in this DM") }
            if let id, !id.isEmpty, messages.contains(where: { $0.id == id }) { throw FakeError("a message with that id is stored already") }
            if oldApp, !legacy, !user(senderId).backups.isEmpty {
                dropped += 1
                return nil
            }
            let message = DirectMessage(id: id ?? "m\(messages.count + 1)", dmChannelId: dmChannelId, senderId: senderId,
                                        ciphertext: ciphertext, mlsEpoch: mlsEpoch, createdAt: tick())
            messages.append(message)
            return message
        }
    }

    private let lock = NSLock()
    private var state: State

    fileprivate func locked<T>(_ body: (inout State) throws -> T) rethrows -> T {
        try lock.withLock { try body(&state) }
    }

    init(_ legacy: Bool = false) {
        state = State(legacy: legacy)
    }

    // MARK: - What tests read and set

    var legacy: Bool {
        get { locked { $0.legacy } }
        set { locked { $0.legacy = newValue } }
    }

    /// Every user's rows, live (by user id).
    var users: [String: User] {
        let ids = locked { Array($0.users.keys) }
        return Dictionary(uniqueKeysWithValues: ids.map { ($0, User(self, $0)) })
    }

    var dms: [String: [String]] { locked { $0.dms } }
    /// Settable, as the desktop's tests splice `server.messages` (a restore loses what was stored since).
    var messages: [DirectMessage] {
        get { locked { $0.messages } }
        set { locked { $0.messages = newValue } }
    }
    var shares: [Share] { locked { $0.shares } }

    var calls: [String] {
        get { locked { $0.calls } }
        set { locked { $0.calls = newValue } }
    }

    /// Backup writes refused because another was written first.
    var conflicts: Int {
        get { locked { $0.conflicts } }
        set { locked { $0.conflicts = newValue } }
    }

    /// DMs dropped because the sending session wasn't one of its set-up account's computers.
    var dropped: Int {
        get { locked { $0.dropped } }
        set { locked { $0.dropped = newValue } }
    }

    /// Notes to yourself refused (sendNote).
    var refusedNotes: Int {
        get { locked { $0.refusedNotes } }
        set { locked { $0.refusedNotes = newValue } }
    }

    /// Setting up needs an approval too, as on the real server (keys.rs). Off unless a test turns it
    /// on: most tests set accounts up without one, and the Rust tests hold the server to the rule.
    var requireSetupApproval: Bool {
        get { locked { $0.requireSetupApproval } }
        set { locked { $0.requireSetupApproval = newValue } }
    }

    /// Also keep, as keys.rs prune_versions does, the newest version each computer that started
    /// (dm_devices: it touched, and wasn't removed) wrote. Off by default: the tests written before
    /// review 6 ran without it; the scenario simulator's extended runs turn it on.
    var realPrune: Bool {
        get { locked { $0.realPrune } }
        set { locked { $0.realPrune = newValue } }
    }

    /// The server's clock now (the time the last tick gave).
    var now: String { locked { JS.isoString(ms: $0.clock) } }

    /// A step of the server's clock: a second on.
    func tick() -> String { locked { $0.tick() } }

    /// As the server after `userId` confirmed with their Athion password: a grant for one key change;
    /// for exactly `change` when given (as the real server always is), else for any (tests that
    /// aren't about it).
    func approve(_ userId: String, _ change: KeyChange? = nil) -> String {
        locked { s in
            // Numbered by a counter: by the map's size, a grant made after one was used could take the
            // name of one still waiting, and with it replace the change that one allows.
            s.grantsMade += 1
            let grant = "grant-\(s.grantsMade)-\(userId)"
            s.grants[grant] = Grant(userId: userId, change: change)
            return grant
        }
    }

    /// `userId`'s rows, made if there are none; live (see User).
    func user(_ id: String) -> User {
        locked { $0.ensure(id) }
        return User(self, id)
    }

    func dm(_ id: String, _ a: String, _ b: String) {
        locked { s in
            s.dms[id] = [a, b]
            s.ensure(a)
            s.ensure(b)
        }
    }

    // MARK: - Events

    /// A gateway connection of `userId`: gets the events the server sends that user. The function it
    /// gives disconnects.
    func connect(_ userId: String, _ handler: @escaping Handler) -> @Sendable () -> Void {
        let id = locked { s in
            s.listenersMade += 1
            s.listeners[userId, default: []].append((s.listenersMade, handler))
            return s.listenersMade
        }
        return { [weak self] in self?.locked { $0.listeners[userId]?.removeAll { $0.id == id } } }
    }

    /// An account whose serial work settle() waits for too (the computers' accounts, from signIn).
    func watch(_ account: DMKeyAccount) {
        locked { s in
            if !s.watched.contains(where: { $0 === account }) { s.watched.append(account) }
        }
    }

    // MARK: - Writes that race

    /// `userId`'s backup writes wait at the door until releaseWrites(): for writers that race.
    func holdWrites(_ userId: String) {
        locked { s in
            s.held = []
            s.holding = userId
        }
    }

    func writesWaiting(_ count: Int) async throws {
        var tries = 0
        while tries < 2000, (locked { $0.held?.count ?? 0 }) < count {
            tries += 1
            try? await Task.sleep(for: .milliseconds(1))
        }
        let arrived = locked { $0.held?.count }
        if (arrived ?? 0) < count { throw FakeError("only \(arrived.map(String.init) ?? "undefined") writes arrived") }
    }

    func releaseWrites() {
        let held = locked { s in
            let held = s.held ?? []
            s.held = nil
            return held
        }
        for go in held { go.resume() }
    }

    /// A write of `userId`'s waits here while writes are held.
    private func door(_ userId: String) async {
        guard locked({ $0.held != nil && $0.holding == userId }) else { return }
        await withCheckedContinuation { (go: CheckedContinuation<Void, Never>) in
            let waits = locked { s in
                guard s.held != nil, s.holding == userId else { return false }
                s.held!.append(go)
                return true
            }
            if !waits { go.resume() }
        }
    }

    // MARK: - Settling

    /// Rounds settle() makes at most, and the quiet ones in a row it waits for.
    static let settleRounds = 500
    static let quietRounds = 3

    /// Waits until no event is pending and no call is in progress, including work they start in the
    /// background (a computer writing a pin it just learned). While writes are held, events only.
    ///
    /// Each round also waits for the serial queue of every account a computer signed in with
    /// (watch): the phone's account queues some background work from a Task (a sync after a pin, a
    /// start after a 409), which reaches the queue a moment after the desktop's would, between calls.
    /// A queue that moved on since the last look counts as work. So settle() must never be called
    /// from inside a watched account's serial work (it would wait for itself).
    func settle() async {
        var quiet = 0
        var rounds = 0
        while quiet < Self.quietRounds && rounds < Self.settleRounds {
            rounds += 1
            try? await Task.sleep(for: .milliseconds(1))
            let (now, holding, accounts) = locked { s in
                let calls = s.held != nil ? [] : Array(s.inFlight.values)
                let now = s.pending + calls
                s.pending = []
                return (now, s.held != nil, s.watched)
            }
            var busy = !now.isEmpty
            for task in now { await task.value }
            if !holding {
                for account in accounts {
                    guard let queue = await account.queue else { continue }
                    let key = ObjectIdentifier(account)
                    let moved = locked { s in
                        let moved = s.queuesSeen[key] != queue
                        s.queuesSeen[key] = queue
                        return moved
                    }
                    if moved { busy = true }
                    await queue.value
                }
            }
            if busy { quiet = 0 } else { quiet += 1 }
        }
    }

    // MARK: - Messages

    /// As the gateway stores a DM; `id` as the app chose it (the server stores it once under that id),
    /// else a new one. For a session that never said which computer it is (a 0.6 app, or a fresh
    /// sign-in on a removed computer) use the `oldApp:` form.
    @discardableResult
    func sendDm(_ senderId: String, _ dmChannelId: String, _ ciphertext: String, _ mlsEpoch: Int = 1, id: String? = nil) throws -> DirectMessage {
        try locked { try $0.sendDm(senderId, dmChannelId, ciphertext, mlsEpoch, false, id)! }
    }

    /// `oldApp`: once the account set up, the server drops what such a session sends
    /// (ws/handler/dm.rs send_dm), and this answers nil. Without it, the server stores what it is
    /// given: as an honest server from one of the account's computers, or as a compromised one.
    @discardableResult
    func sendDm(_ senderId: String, _ dmChannelId: String, _ ciphertext: String, _ mlsEpoch: Int, oldApp: Bool, id: String? = nil) throws -> DirectMessage? {
        try locked { try $0.sendDm(senderId, dmChannelId, ciphertext, mlsEpoch, oldApp, id) }
    }

    /// As the gateway stores a note to yourself (ws/handler/dm.rs send_note): only v2, under the id it
    /// names, saying the account set up, sealed from and to the key the account's latest version names;
    /// nothing before the account set up. Anything else is refused: this throws, as the app hears the
    /// refusal. Checked against the latest version as it is when the note is stored.
    @discardableResult
    func sendNote(_ senderId: String, _ dmChannelId: String, _ ciphertext: String, _ id: String? = nil) throws -> DirectMessage {
        try locked { s in
            guard let pair = s.dms[dmChannelId], pair[0] == senderId, pair[1] == senderId else { throw FakeError("not this person's notes") }
            let latest = s.user(senderId).backups.last
            let current = latest.flatMap { Keys.wireKeyId($0.publicKey) } ?? ""
            let header = DMMessageCrypto.header(ciphertext)
            guard !current.isEmpty, let header, let id, !id.isEmpty, same(header.id, id), header.setUp, same(header.from, current), same(header.to, current) else {
                s.refusedNotes += 1
                throw FakeError("Not sent: your account's key changed just now. Send it again.")
            }
            return try s.sendDm(senderId, dmChannelId, ciphertext, 1, false, id)!
        }
    }

    /// A message stored as given, past every rule: a compromised server's (or one it lets anyone write).
    @discardableResult
    func forgeDm(_ senderId: String, _ dmChannelId: String, _ ciphertext: String, _ id: String) -> DirectMessage {
        locked { s in
            let message = DirectMessage(id: id, dmChannelId: dmChannelId, senderId: senderId, ciphertext: ciphertext, mlsEpoch: 1, createdAt: s.tick())
            s.messages.append(message)
            return message
        }
    }

    /// A version put straight on the server, as a compromised server could (or a computer it lets
    /// write): `verifier` is the hash of the write key its next writer must show, when it has one.
    @discardableResult
    func inject(_ userId: String, _ v: Version, _ verifier: String? = nil) -> KeyBackup {
        locked { s in
            let version = (s.user(userId).backups.last?.version ?? 0) + 1
            let backup = KeyBackup(version: version, publicKey: v.publicKey, sealedKey: v.sealedKey, deviceKeys: v.deviceKeys, data: v.data,
                                   createdAt: s.tick(), writer: v.writer, signature: v.signature)
            s.users[userId]!.backups.append(backup)
            if let verifier, !verifier.isEmpty { s.users[userId]!.verifiers[version] = verifier }
            s.pruneVersions(userId)
            s.emit(userId, .dmKeyBackupChanged(version: version))
            return backup
        }
    }

    // MARK: - Sessions

    /// The sessions, and which computer each said it is, as a backup of the database holds them.
    func saveSessions() -> SavedSessions {
        locked { SavedSessions(sessions: $0.sessions, devices: $0.sessionDevice) }
    }

    /// Puts back what saveSessions() saved, as restoring the database does: sessions made since answer 401.
    func restoreSessions(_ saved: SavedSessions) {
        locked { s in
            s.sessions = saved.sessions
            s.sessionDevice = saved.devices
        }
    }

    /// A session signed out by the server answers 401 to everything.
    func signedIn(_ session: String) -> Bool {
        locked { $0.sessions[session] != nil }
    }

    /// The computer the session behind `api` said it is (touchDevice), if it is still signed in.
    func boundDevice(_ api: any DMKeysAPI) -> String? {
        guard let session = (api as? FakeSession)?.session else { return nil }
        return locked { $0.sessions[session] != nil ? $0.sessionDevice[session] : nil }
    }

    /// What apiFor() hands out, when a test answers some routes otherwise (the desktop's tests
    /// replace `server.apiFor`; see PatchedAPI). Given the user and their honest session.
    var wrapAPI: (@Sendable (_ userId: String, _ honest: FakeSession) -> any DMKeysAPI)? {
        get { wrapLock.withLock { wrap } }
        set { wrapLock.withLock { wrap = newValue } }
    }

    private let wrapLock = NSLock()
    private var wrap: (@Sendable (String, FakeSession) -> any DMKeysAPI)?

    /// The routes as `userId` calls them, in a session of their own until the server signs it out.
    func apiFor(_ userId: String) -> any DMKeysAPI {
        let honest = honestApiFor(userId)
        return wrapAPI.map { $0(userId, honest) } ?? honest
    }

    /// apiFor() as the server has it, whatever wrapAPI does.
    func honestApiFor(_ userId: String) -> FakeSession {
        let session = locked { s in
            let session = "session-\(s.sessions.count + 1)-\(String(UInt64.random(in: 0...UInt64.max), radix: 36))"
            s.sessions[session] = userId
            return session
        }
        return FakeSession(self, userId, session)
    }

    /// A call through a session: 401 once it is signed out, else tracked for settle() until it ends.
    fileprivate func inSession<T: Sendable>(_ session: String, _ route: @escaping @Sendable () async throws -> T) async throws -> T {
        if !signedIn(session) { throw Self.apiError(401, "Not signed in") }
        let work = Task { try await route() }
        locked { s in
            s.callsMade += 1
            let id = s.callsMade
            s.inFlight[id] = Task { [weak self] in
                _ = await work.result
                self?.locked { $0.inFlight[id] = nil }
            }
        }
        return try await work.value
    }

    // MARK: - Checks

    static func apiError(_ status: Int, _ error: String? = nil, _ extra: [String: JSONValue] = [:]) -> APIError {
        var body = extra
        if let error { body["error"] = .string(error) }
        return APIError(status: status, body: .object(body))
    }

    /// A public key's id, as the apps make it (primitives.ts keyId); "" for what isn't one.
    static func wireKeyId(_ wire: String) -> String {
        Keys.wireKeyId(wire) ?? ""
    }

    /// SHA-256 (base64) of a base64 value's bytes.
    static func sha256Base64(_ value: String) throws -> String {
        Base64.encode(Bytes.sha256(try Base64.decode(value)))
    }

    /// SHA-256 of a session token, base64.
    static func sessionHashOf(_ session: String) -> String {
        Base64.encode(Bytes.sha256(Data(session.utf8)))
    }

    /// A public key as the apps send it: base64 of a JWK for a point on P-256.
    static func validKey(_ key: String) -> Bool {
        let length = key.utf16.count
        guard length > 0, length <= 1024, let jwk = Keys.parseWire(key) else { return false }
        return (try? Keys.importPublic(jwk)) != nil
    }

    /// A computer's id as both apps make it, and as the server takes it (keys.rs valid_device_id): 16
    /// characters of base64url, `/^[A-Za-z0-9_-]{16}$/`.
    static func validDeviceId(_ id: String) -> Bool {
        let units = Array(id.utf16)
        return units.count == 16 && units.allSatisfy { u in
            (0x30...0x39).contains(u) || (0x41...0x5A).contains(u) || (0x61...0x7A).contains(u) || u == 0x5F || u == 0x2D
        }
    }

    static func validBackup(_ w: KeyBackupWrite) -> Bool {
        ([w.publicKey] + w.pastPublicKeys).allSatisfy(validKey) && shapeOk(w)
    }

    static func shapeOk(_ w: KeyBackupWrite) -> Bool {
        let length = { (s: String) in s.utf16.count }
        return w.expectedVersion >= 0 && w.pastPublicKeys.count <= 256 && (w.writer.map(validDeviceId) ?? true)
            && (w.signature.map { length($0) > 0 && length($0) <= 256 } ?? true)
            && (w.removeDevices ?? []).allSatisfy(validDeviceId)
            && length(w.sealedKey) > 0 && length(w.sealedKey) <= 1024 && length(w.data) > 0 && length(w.data) <= 1 << 20
            && w.deviceKeys.count <= 64 && w.deviceKeys.allSatisfy { validDeviceId($0.key) && length($0.value) > 0 && length($0.value) <= 1024 }
    }

    // MARK: - The routes (fake-server.ts routesFor)

    private func notFound() throws {
        if legacy { throw Self.apiError(404) }
    }

    private func call(_ userId: String, _ name: String) {
        locked { $0.calls.append("\(userId):\(name)") }
    }

    fileprivate func setPublicKey(_ userId: String, _ publicKey: String) throws {
        call(userId, "setPublicKey")
        if !Self.validKey(publicKey) { throw Self.apiError(400, "Invalid public key") }
        try locked { s in
            // Once set up, nothing a 0.6 app (or a stolen session) uploads goes into the history.
            if !s.legacy, !s.user(userId).backups.isEmpty { throw Self.apiError(409, "This account's DM key comes from its key backup") }
            s.record(userId, publicKey)
            s.setCurrent(userId, publicKey)
            s.trimHistory(userId)
        }
    }

    fileprivate func getPublicKey(_ id: String) -> String? {
        locked { $0.user(id).current }
    }

    fileprivate func getPublicKeys(_ id: String) throws -> PublicKeyHistory {
        try notFound()
        return locked { s in
            let u = s.user(id)
            let keys = State.byLastSeen(u.history).prefix(Self.maxHistory).map { PublicKeyHistory.Entry(publicKey: $0) }
            return PublicKeyHistory(current: u.current, setUp: !u.backups.isEmpty, keys: Array(keys))
        }
    }

    fileprivate func getKeyBackup(_ userId: String, _ version: Int?) throws -> KeyBackup? {
        try notFound()
        let backups = locked { $0.user(userId).backups }
        guard let version else { return backups.last }
        guard let found = backups.first(where: { $0.version == version }) else { throw Self.apiError(404, "No such backup version") }
        return found
    }

    fileprivate func listKeyBackups(_ userId: String) throws -> [KeyBackupVersion] {
        try notFound()
        return locked { $0.user(userId).backups.reversed().map { KeyBackupVersion(version: $0.version, sealedKey: $0.sealedKey, createdAt: $0.createdAt) } }
    }

    fileprivate func putKeyBackup(_ userId: String, _ session: String, _ write: KeyBackupWrite, _ grant: String?) async throws -> KeyBackupWritten {
        try notFound()
        call(userId, "putKeyBackup")
        if !Self.validBackup(write) { throw Self.apiError(400, "Invalid key backup") }
        await door(userId)
        // Worked out before the version check: from it to storing the version nothing waits, as the
        // real server does both in one transaction.
        let newKeyId = Self.wireKeyId(write.publicKey)
        let shown = present(write.writeProof) ? try Self.sha256Base64(write.writeProof!) : nil
        return try locked { s in
            let user = s.user(userId)
            let latest = user.backups.last?.version ?? 0
            if write.expectedVersion != latest {
                s.conflicts += 1
                throw Self.apiError(409, "The key backup changed meanwhile", ["version": .number(Double(latest))])
            }
            // Once set up, a new key needs a fresh approval, used up by the change.
            let changesKey = (latest == 0 && s.requireSetupApproval) || (latest > 0 && user.current != nil && user.current != write.publicKey)
            let given = grant.flatMap { s.grants[$0] }
            // As keys.rs infers it: start over signs the others out; a rotation removes nobody.
            let removing = write.removeDevices ?? []
            let wanted: KeyChange = latest == 0
                ? KeyChange(action: .setup, keyId: newKeyId)
                : write.signOutOthers == true
                    ? KeyChange(action: .startOver, keyId: newKeyId)
                    : removing.isEmpty
                        ? KeyChange(action: .rotate, keyId: newKeyId)
                        : removing.count == 1
                            ? KeyChange(action: .remove, deviceId: removing[0], keyId: newKeyId)
                            : KeyChange(action: .startOver, keyId: newKeyId)
            let allowed = given?.change == nil || given!.change == wanted
            let approved = changesKey && given?.userId == userId && allowed
            // Once set up, only a computer of the account writes, as itself, holding the latest
            // version's backup key (keys.rs put_backup).
            if latest > 0, s.sessionDevice[session] != write.writer {
                throw Self.apiError(403, "Only one of your computers can change your key backup")
            }
            if write.deviceKeys.keys.contains(where: { user.removedDevices.contains($0) }) {
                throw Self.apiError(400, "A removed computer can't come back into your key backup")
            }
            if latest > 0, !approved, shown == nil || shown != user.verifiers[latest] {
                throw Self.apiError(403, "Only a computer that holds your backup key can change it")
            }
            if changesKey, !approved {
                throw Self.apiError(403, "Changing your encryption key needs you to approve it in Athion first", ["reauth": .bool(true)])
            }
            if !removing.isEmpty, !approved { throw Self.apiError(400, "Removing a computer gives the account a new key") }
            if write.signOutOthers == true, !approved { throw Self.apiError(400, "Signing out your other sessions comes with starting over") }
            // Seals: a new one only for the writer itself; one the latest had is left out only by an
            // approved key change (keys.rs put_backup).
            if latest > 0 {
                let previous = user.backups.last!.deviceKeys
                if write.deviceKeys.keys.contains(where: { previous[$0] == nil && $0 != write.writer }) {
                    throw Self.apiError(400, "A version seals your backup key only for your computers and the one writing it")
                }
                if !approved, previous.keys.contains(where: { write.deviceKeys[$0] == nil }) {
                    throw Self.apiError(400, "A computer leaves your key backup only when you remove it")
                }
            }
            if approved { s.grants[grant!] = nil }
            let version = latest + 1
            let createdAt = s.tick()
            s.users[userId]!.backups.append(KeyBackup(version: version, publicKey: write.publicKey, sealedKey: write.sealedKey,
                                                      deviceKeys: write.deviceKeys, data: write.data, createdAt: createdAt,
                                                      writer: write.writer, signature: write.signature))
            s.users[userId]!.verifiers[version] = write.writeVerifier
            // Keys others read with: the first backup's and approved changes' only.
            for key in write.pastPublicKeys + [write.publicKey] where latest == 0 || approved || s.users[userId]!.history[key] != nil {
                s.record(userId, key)
            }
            for id in removing {
                s.users[userId]!.removedDevices.insert(id)
                s.users[userId]!.devices[id] = nil
            }
            // (The real server also signs out a removed computer's sessions; here it stays signed in,
            // so tests can see what it still reads.)
            if write.signOutOthers == true {
                for (other, owner) in s.sessions where owner == userId && other != session { s.sessions[other] = nil }
            }
            s.pruneVersions(userId)
            s.setCurrent(userId, write.publicKey, latest == 0)
            s.trimHistory(userId)
            s.emit(userId, .dmKeyBackupChanged(version: version))
            return KeyBackupWritten(version: version, createdAt: createdAt)
        }
    }

    fileprivate func touchDevice(_ userId: String, _ session: String, _ id: String, _ claim: DeviceClaim?) throws {
        try notFound()
        if !Self.validDeviceId(id) { throw Self.apiError(400, "Invalid device id") }
        let statement = JSText.array([.string("flux-dm-session-v1"), .string(userId), .string(id), .string(Self.sessionHashOf(session))]).utf8
        let proven = { (key: String) -> Bool in
            guard let claim, let jwk = Keys.parseWire(key) else { return false }
            return Signing.verify(jwk, claim.proof, statement)
        }
        try locked { s in
            let user = s.user(userId)
            if user.removedDevices.contains(id) { throw Self.apiError(410, "This computer was removed from your account") }
            // A session is a computer only if it proves it holds the signing key that computer first
            // claimed its id with (keys.rs touch_device).
            let bound = s.sessionDevice[session]
            if let bound, bound != id { throw Self.apiError(409, "This session belongs to another computer") }
            let newKey = claim.flatMap { proven($0.signingKey) ? $0.signingKey : nil }
            if bound == nil {
                let registered = user.signingKeys[id]
                let taken = s.sessionDevice.contains { session, device in device == id && s.sessions[session] == userId }
                let refused = present(registered) ? !proven(registered!) : taken || (claim != nil && newKey == nil)
                if refused { throw Self.apiError(409, "Another computer of yours has this id") }
                s.sessionDevice[session] = id
            }
            if let newKey, s.users[userId]!.signingKeys[id] == nil { s.users[userId]!.signingKeys[id] = newKey }
            let now = s.tick()
            let createdAt = s.users[userId]!.devices[id]?.createdAt ?? now
            s.users[userId]!.devices[id] = DeviceSeen(id: id, createdAt: createdAt, lastSeen: now)
        }
    }

    /// In the order the computers first started (the desktop's Map keeps insertion order).
    fileprivate func listDevices(_ userId: String) throws -> [DeviceSeen] {
        try notFound()
        return locked { $0.user(userId).devices.values.sorted { ($0.createdAt, $0.id) < ($1.createdAt, $1.id) } }
    }

    fileprivate func shareKeys(_ userId: String, _ session: String, _ dmChannelId: String, _ data: String) throws {
        try notFound()
        try locked { s in
            guard let pair = s.dms[dmChannelId], pair.contains(userId) else { throw Self.apiError(403, "Not a participant in this DM") }
            // Once set up, only one of the account's computers shares keys (keys.rs share_keys).
            let backups = s.user(userId).backups
            let device = s.sessionDevice[session]
            if !backups.isEmpty, !(device.map { present(backups.last!.deviceKeys[$0]) } ?? false) {
                throw Self.apiError(403, "Only one of your computers can share your keys")
            }
            let recipientId = pair[0] == userId ? pair[1] : pair[0]
            s.sharesMade += 1
            s.shares.append(Share(id: "s\(s.shares.count + 1)", dmChannelId: dmChannelId, senderId: userId, recipientId: recipientId, data: data,
                                  createdAt: s.tick(), serial: s.sharesMade))
            let mine = s.shares.filter { $0.dmChannelId == dmChannelId && $0.senderId == userId }
            for old in mine.dropLast(Self.keptShares) { s.shares.removeAll { $0.serial == old.serial } }
            s.emit(recipientId, .dmKeyShare(dmChannelId: dmChannelId))
        }
    }

    fileprivate func getKeyShares(_ userId: String, _ dmChannelId: String) throws -> [KeyShare] {
        try notFound()
        return try locked { s in
            guard let pair = s.dms[dmChannelId], pair.contains(userId) else { throw Self.apiError(403, "Not a participant in this DM") }
            return s.shares.filter { $0.dmChannelId == dmChannelId && $0.recipientId == userId }.map(\.keyShare)
        }
    }
}

/// One signed-in session's routes, as FakeServer.apiFor hands them out: every call answers 401 once
/// the server signed the session out, and settle() waits for each while it runs.
final class FakeSession: DMKeysAPI, @unchecked Sendable {
    let server: FakeServer
    let userId: String
    let session: String

    fileprivate init(_ server: FakeServer, _ userId: String, _ session: String) {
        self.server = server
        self.userId = userId
        self.session = session
    }

    private func run<T: Sendable>(_ route: @escaping @Sendable () async throws -> T) async throws -> T {
        try await server.inSession(session, route)
    }

    func setPublicKey(_ publicKey: String) async throws {
        try await run { try self.server.setPublicKey(self.userId, publicKey) }
    }

    func getPublicKey(_ userId: String) async throws -> String? {
        try await run { self.server.getPublicKey(userId) }
    }

    func getPublicKeys(_ userId: String) async throws -> PublicKeyHistory {
        try await run { try self.server.getPublicKeys(userId) }
    }

    func getKeyBackup(version: Int?) async throws -> KeyBackup? {
        try await run { try self.server.getKeyBackup(self.userId, version) }
    }

    func listKeyBackups() async throws -> [KeyBackupVersion] {
        try await run { try self.server.listKeyBackups(self.userId) }
    }

    func putKeyBackup(_ write: KeyBackupWrite, grant: String?) async throws -> KeyBackupWritten {
        try await run { try await self.server.putKeyBackup(self.userId, self.session, write, grant) }
    }

    func touchDevice(_ deviceId: String, claim: DeviceClaim?) async throws {
        try await run { try self.server.touchDevice(self.userId, self.session, deviceId, claim) }
    }

    func listDevices() async throws -> [DeviceSeen] {
        try await run { try self.server.listDevices(self.userId) }
    }

    func sessionHash() async throws -> String {
        try await run { FakeServer.sessionHashOf(self.session) }
    }

    func shareKeys(_ dmChannelId: String, data: String) async throws {
        try await run { try self.server.shareKeys(self.userId, self.session, dmChannelId, data) }
    }

    func getKeyShares(_ dmChannelId: String) async throws -> [KeyShare] {
        try await run { try self.server.getKeyShares(self.userId, dmChannelId) }
    }
}

/// A session's routes with some answered otherwise, as a desktop test spreads `{ ...api, route }`.
/// Every route not given is `base`'s.
struct PatchedAPI: DMKeysAPI {
    let base: any DMKeysAPI
    private let patchedSetPublicKey: (@Sendable (String) async throws -> Void)?
    private let patchedGetPublicKey: (@Sendable (String) async throws -> String?)?
    private let patchedGetPublicKeys: (@Sendable (String) async throws -> PublicKeyHistory)?
    private let patchedGetKeyBackup: (@Sendable (Int?) async throws -> KeyBackup?)?
    private let patchedListKeyBackups: (@Sendable () async throws -> [KeyBackupVersion])?
    private let patchedPutKeyBackup: (@Sendable (KeyBackupWrite, String?) async throws -> KeyBackupWritten)?
    private let patchedTouchDevice: (@Sendable (String, DeviceClaim?) async throws -> Void)?
    private let patchedListDevices: (@Sendable () async throws -> [DeviceSeen])?
    private let patchedSessionHash: (@Sendable () async throws -> String)?
    private let patchedShareKeys: (@Sendable (String, String) async throws -> Void)?
    private let patchedGetKeyShares: (@Sendable (String) async throws -> [KeyShare])?

    init(_ base: any DMKeysAPI,
         setPublicKey: (@Sendable (String) async throws -> Void)? = nil,
         getPublicKey: (@Sendable (String) async throws -> String?)? = nil,
         getPublicKeys: (@Sendable (String) async throws -> PublicKeyHistory)? = nil,
         getKeyBackup: (@Sendable (Int?) async throws -> KeyBackup?)? = nil,
         listKeyBackups: (@Sendable () async throws -> [KeyBackupVersion])? = nil,
         putKeyBackup: (@Sendable (KeyBackupWrite, String?) async throws -> KeyBackupWritten)? = nil,
         touchDevice: (@Sendable (String, DeviceClaim?) async throws -> Void)? = nil,
         listDevices: (@Sendable () async throws -> [DeviceSeen])? = nil,
         sessionHash: (@Sendable () async throws -> String)? = nil,
         shareKeys: (@Sendable (String, String) async throws -> Void)? = nil,
         getKeyShares: (@Sendable (String) async throws -> [KeyShare])? = nil) {
        self.base = base
        patchedSetPublicKey = setPublicKey
        patchedGetPublicKey = getPublicKey
        patchedGetPublicKeys = getPublicKeys
        patchedGetKeyBackup = getKeyBackup
        patchedListKeyBackups = listKeyBackups
        patchedPutKeyBackup = putKeyBackup
        patchedTouchDevice = touchDevice
        patchedListDevices = listDevices
        patchedSessionHash = sessionHash
        patchedShareKeys = shareKeys
        patchedGetKeyShares = getKeyShares
    }

    func setPublicKey(_ publicKey: String) async throws {
        if let patchedSetPublicKey { try await patchedSetPublicKey(publicKey) } else { try await base.setPublicKey(publicKey) }
    }

    func getPublicKey(_ userId: String) async throws -> String? {
        if let patchedGetPublicKey { return try await patchedGetPublicKey(userId) }
        return try await base.getPublicKey(userId)
    }

    func getPublicKeys(_ userId: String) async throws -> PublicKeyHistory {
        if let patchedGetPublicKeys { return try await patchedGetPublicKeys(userId) }
        return try await base.getPublicKeys(userId)
    }

    func getKeyBackup(version: Int?) async throws -> KeyBackup? {
        if let patchedGetKeyBackup { return try await patchedGetKeyBackup(version) }
        return try await base.getKeyBackup(version: version)
    }

    func listKeyBackups() async throws -> [KeyBackupVersion] {
        if let patchedListKeyBackups { return try await patchedListKeyBackups() }
        return try await base.listKeyBackups()
    }

    func putKeyBackup(_ write: KeyBackupWrite, grant: String?) async throws -> KeyBackupWritten {
        if let patchedPutKeyBackup { return try await patchedPutKeyBackup(write, grant) }
        return try await base.putKeyBackup(write, grant: grant)
    }

    func touchDevice(_ deviceId: String, claim: DeviceClaim?) async throws {
        if let patchedTouchDevice { try await patchedTouchDevice(deviceId, claim) } else { try await base.touchDevice(deviceId, claim: claim) }
    }

    func listDevices() async throws -> [DeviceSeen] {
        if let patchedListDevices { return try await patchedListDevices() }
        return try await base.listDevices()
    }

    func sessionHash() async throws -> String {
        if let patchedSessionHash { return try await patchedSessionHash() }
        return try await base.sessionHash()
    }

    func shareKeys(_ dmChannelId: String, data: String) async throws {
        if let patchedShareKeys { try await patchedShareKeys(dmChannelId, data) } else { try await base.shareKeys(dmChannelId, data: data) }
    }

    func getKeyShares(_ dmChannelId: String) async throws -> [KeyShare] {
        if let patchedGetKeyShares { return try await patchedGetKeyShares(dmChannelId) }
        return try await base.getKeyShares(dmChannelId)
    }
}
