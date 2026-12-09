import CryptoKit
import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

// src/lib/dm-keys/__tests__/hardening.test.ts, test for test, against the desktop's fakes ported
// (DMFakes/): the DM keys after the security review (docs/E2EE.md, "Trusting a version"), what the
// review's own proofs don't already pin down.
//
// Where Swift isn't JavaScript:
// - The desktop's tests replace a route on a session object after it signed in (`vi.spyOn(mac.api,
//   ...)`, `pc.api.putKeyBackup = ...`), and the account sees it, holding that object. The phone's
//   account holds its session as it was given, so those tests hand out sessions that can be steered
//   later (SpiedAPI, through `server.wrapAPI`) from the start.
// - The desktop holds reading the record (`vi.mock` of local.js) after the read, and the page runs
//   other work meanwhile. The phone reads its record without waiting (DMKeyStore is synchronous), so
//   the hold sits just before the start reads, and the read hands back the record as it was when the
//   hold began (GatedStore): the same record, met after the same work.
// - The first test is about WebCrypto keys that can't be exported, and IndexedDB records from before
//   a format change. The phone has neither: see there.

private let DM = "dm-ab"

private func setting() -> FakeServer {
    let server = FakeServer()
    server.dm(DM, "alice", "bob")
    return server
}

/// The id of a key as the server hands it out.
private func keyId_(_ wire: String) throws -> String {
    try Keys.keyId(try #require(Keys.parseWire(wire)))
}

/// `{ ...message, id }` / `{ ...message, senderId }`.
private func delivered(_ m: DirectMessage, id: String? = nil, senderId: String? = nil) -> DirectMessage {
    DirectMessage(id: id ?? m.id, dmChannelId: m.dmChannelId, senderId: senderId ?? m.senderId, ciphertext: m.ciphertext,
                  mlsEpoch: m.mlsEpoch, createdAt: m.createdAt, fromOldApp: m.fromOldApp)
}

/// `await expect(run()).rejects.toThrow(/text/)`.
private func expectThrows(matching text: String, sourceLocation: SourceLocation = #_sourceLocation,
                          _ run: () async throws -> Void) async {
    do {
        try await run()
        Issue.record("Expected an error matching \"\(text)\"", sourceLocation: sourceLocation)
    } catch {
        #expect(error.localizedDescription.contains(text), "\(error.localizedDescription)", sourceLocation: sourceLocation)
    }
}

/// Some of a user's rows, as the desktop's tests copy them to put back later
/// (`Object.assign(alice, snapshot)`): only these fields change when they are put back.
private struct Rows {
    var backups: [KeyBackup]
    var current: String?
    var history: [String: FakeServer.Seen]
    var verifiers: [Int: String]
    /// Only where the test copies it.
    var removedDevices: Set<String>?

    init(_ user: FakeServer.User, removedDevices: Bool = false) {
        let record = user.record
        backups = record.backups
        current = record.current
        history = record.history
        verifiers = record.verifiers
        self.removedDevices = removedDevices ? record.removedDevices : nil
    }

    func put(_ user: FakeServer.User) {
        var record = user.record
        record.backups = backups
        record.current = current
        record.history = history
        record.verifiers = verifiers
        if let removedDevices { record.removedDevices = removedDevices }
        user.record = record
    }
}

/// A session's routes as a desktop test's `vi.spyOn(api, route)` sees them (each call counted, and
/// `mockRejectedValue`), and its putKeyBackup replaced on the session object. Every route not
/// steered is the honest session's.
private final class SpiedAPI: DMKeysAPI, @unchecked Sendable {
    enum Route: Hashable, Sendable { case getPublicKeys, getKeyShares }

    let honest: any DMKeysAPI
    private let lock = NSLock()
    private var counts: [Route: Int] = [:]
    private var rejection: [Route: any Error] = [:]
    private var replacedPut: (@Sendable (KeyBackupWrite, String?) async throws -> KeyBackupWritten)?

    init(_ honest: any DMKeysAPI) { self.honest = honest }

    /// vi.spyOn, and mockClear: the route's calls counted from zero, from now.
    func spy(_ route: Route) { lock.withLock { counts[route] = 0 } }

    /// mockRejectedValue: every call from now fails so, without reaching the server.
    func reject(_ route: Route, with error: any Error) { lock.withLock { rejection[route] = error } }

    func calls(_ route: Route) -> Int { lock.withLock { counts[route] ?? 0 } }

    /// `api.putKeyBackup = ...`.
    func replacePutKeyBackup(_ route: @escaping @Sendable (KeyBackupWrite, String?) async throws -> KeyBackupWritten) {
        lock.withLock { replacedPut = route }
    }

    private func called(_ route: Route) throws {
        let error = lock.withLock { () -> (any Error)? in
            counts[route, default: 0] += 1
            return rejection[route]
        }
        if let error { throw error }
    }

    func setPublicKey(_ publicKey: String) async throws { try await honest.setPublicKey(publicKey) }
    func getPublicKey(_ userId: String) async throws -> String? { try await honest.getPublicKey(userId) }

    func getPublicKeys(_ userId: String) async throws -> PublicKeyHistory {
        try called(.getPublicKeys)
        return try await honest.getPublicKeys(userId)
    }

    func getKeyBackup(version: Int?) async throws -> KeyBackup? { try await honest.getKeyBackup(version: version) }
    func listKeyBackups() async throws -> [KeyBackupVersion] { try await honest.listKeyBackups() }

    func putKeyBackup(_ write: KeyBackupWrite, grant: String?) async throws -> KeyBackupWritten {
        if let replaced = lock.withLock({ replacedPut }) { return try await replaced(write, grant) }
        return try await honest.putKeyBackup(write, grant: grant)
    }

    func touchDevice(_ deviceId: String, claim: DeviceClaim?) async throws { try await honest.touchDevice(deviceId, claim: claim) }
    func listDevices() async throws -> [DeviceSeen] { try await honest.listDevices() }
    func sessionHash() async throws -> String { try await honest.sessionHash() }
    func shareKeys(_ dmChannelId: String, data: String) async throws { try await honest.shareKeys(dmChannelId, data: data) }

    func getKeyShares(_ dmChannelId: String) async throws -> [KeyShare] {
        try called(.getKeyShares)
        return try await honest.getKeyShares(dmChannelId)
    }
}

/// The desktop test's `gate`: work that waits until it opens.
private final class Gate: @unchecked Sendable {
    private let lock = NSLock()
    private var open = false
    private var waiting: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        await withCheckedContinuation { (go: CheckedContinuation<Void, Never>) in
            let now = lock.withLock { () -> Bool in
                if open { return true }
                waiting.append(go)
                return false
            }
            if now { go.resume() }
        }
    }

    func release() {
        let woken = lock.withLock { () -> [CheckedContinuation<Void, Never>] in
            open = true
            defer { waiting = [] }
            return waiting
        }
        for go in woken { go.resume() }
    }
}

/// A computer's store whose next read of an account's record, once held, hands back the record as it
/// was when the hold began (the desktop's loadAccount held after its read).
private final class GatedStore: DMKeyStore, @unchecked Sendable {
    let base = MemoryDMKeyStore()
    private let lock = NSLock()
    private var held: [String: LocalAccount?] = [:]

    func hold(_ userId: String) throws {
        let record = try base.load(userId)
        lock.withLock { held[userId] = .some(record) }
    }

    func load(_ userId: String) throws -> LocalAccount? {
        if let record = lock.withLock({ held.removeValue(forKey: userId) }) { return record }
        return try base.load(userId)
    }

    func save(_ account: LocalAccount) throws { try base.save(account) }
    func legacyIdentity() -> KeyPairJWK? { base.legacyIdentity() }
    func saveLegacyIdentity(_ pair: KeyPairJWK) throws { try base.saveLegacyIdentity(pair) }
    func claimLegacyIdentity(_ userId: String) -> Bool { base.claimLegacyIdentity(userId) }
}

/// A PC off its own line (pcOffItsLine).
private struct OffItsLine {
    let server: FakeServer
    let mac: Computer
    let pc: Computer
    let alice: FakeServer.User
    let newRecovery: String
    let ownLine: Rows
}

/// A PC off its own line: it writes once more and sleeps, the Mac removes the laptop (a new vault
/// key), and the server goes back to before the PC's write; the Mac puts its version back, under a
/// lower number than the PC's. `ownLine` is the server as it was before it went back, the PC's own
/// line (its write, then the removal).
private func pcOffItsLine() async throws -> OffItsLine {
    let server = setting()
    // So a test can answer a route of the PC's session otherwise (pc.api.putKeyBackup = ...).
    server.wrapAPI = { _, honest in SpiedAPI(honest) }
    let mac = Computer(server, "Mac")
    let pc = Computer(server, "PC")
    let laptop = Computer(server, "Laptop")
    let bobPc = Computer(server, "Bob's PC")
    let recovery = newVaultKey()
    try await mac.signIn("alice")
    try await mac.account.setUp(vaultKey: recovery, grant: nil)
    for c in [pc, laptop] {
        try await c.signIn("alice")
        _ = try await c.account.unlock(vaultKey: recovery)
    }
    try await bobPc.signIn("bob")
    try await bobPc.account.setUp(vaultKey: newVaultKey(), grant: nil)
    try await mac.send(DM, "bob", "hi")
    await server.settle()
    let alice = server.user("alice")
    let snapshot = Rows(alice, removedDevices: true)
    // The PC writes once more (it meets Carol), then sleeps; the Mac removes the laptop.
    server.dm("dm-a-carol", "alice", "carol")
    try await Computer(server, "Carol's PC").signIn("carol")
    _ = try await pc.account.safetyCodeFor("carol")
    await server.settle()
    pc.goOffline()
    _ = await mac.account.prepareKeyChange()
    let newRecovery = try #require(await mac.account.preparedVaultKey)
    let laptopId = try #require(await laptop.account.local).deviceId
    _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice"))
    await server.settle()
    let ownLine = Rows(alice, removedDevices: true)
    // The server goes back; the Mac puts its version back (under a lower number than the PC's).
    snapshot.put(alice)
    alice.removedDevices = []
    try await mac.signIn("alice")
    try await mac.account.restoreServer(grant: server.approve("alice"))
    await server.settle()
    try await pc.signIn("alice")
    return OffItsLine(server: server, mac: mac, pc: pc, alice: alice, newRecovery: newRecovery, ownLine: ownLine)
}

@Suite("DM keys, hardened", .serialized) struct DMHardeningTests {
    // Ported only in part. The desktop holds this computer's private device and signing keys as
    // WebCrypto keys page script can use but never export (extractable false), and upgrades records
    // from before that, which kept the device key as a JWK and had no signing key. The phone has no
    // such keys: its record holds the private halves raw, and what keeps them is the Keychain (the
    // app's own access group, this device only: ios/Shared/DMKeychain.swift), which no test here can
    // reach; what other code is handed is the copy for reading, without them. And no phone record ever
    // held a JWK device key or lacked a signing key (LocalAccount has had both since the port), so
    // there is nothing to upgrade. What is left: a record made on first use holds both keys, usable,
    // and keeps them out of the copy other code reads.
    @Test("keeps this computer's device keys where page script can use them but not take them, upgrading older records")
    func keepsDeviceKeysUsableButNotTakeable() async throws {
        let idb = MemoryDMKeyStore()
        let account = DMKeyAccount(userId: "alice", api: FakeServer().apiFor("alice"), store: idb,
                                   device: { DeviceInfo(name: "Mac", platform: "macOS", fingerprint: nil) })
        let fresh = try await account.loadAccount()
        for pair in [fresh.deviceKey, fresh.signingKey] {
            #expect(try pair.agreement.publicKey.x963Representation == Keys.point(pair.publicKey))
            #expect(try pair.signing.publicKey.x963Representation == Keys.point(pair.publicKey))
        }
        let copy = fresh.forReading()
        #expect(copy.deviceKey.privateKey.isEmpty && copy.signingKey.privateKey.isEmpty)
        #expect(copy.deviceKey.publicKey == fresh.deviceKey.publicKey && copy.signingKey.publicKey == fresh.signingKey.publicKey)
        // Made on first use, and kept as made.
        #expect(try idb.load("alice") == fresh)
    }

    @Test("signs every version it writes, as the computer that wrote it")
    func signsEveryVersion() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let version = try #require(server.user("alice").backups.first)
        #expect(version.writer == (await mac.account.local!.deviceId))
        let signingKey = try #require(await mac.account.ring!.devices.first { $0.id == version.writer }?.signingKey)
        let writer = try #require(version.writer)
        let signature = try #require(version.signature)
        let signed = VersionContent(userId: "alice", version: version.version, writer: writer, publicKey: version.publicKey,
                                    sealedKey: version.sealedKey, deviceKeys: version.deviceKeys, data: version.data)
        #expect(Versions.verify(signed, signature, signingKey))
        var changed = signed
        changed.data = String(version.data.dropFirst())
        #expect(!Versions.verify(changed, signature, signingKey))
    }

    @Test("after a version it can't trust: stays ready, says so, and writes the account's own over it")
    func writesOverAVersionItCantTrust() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        // Junk from something holding the backup key (a stolen computer): a session alone can't write.
        let latest = try #require(server.user("alice").backups.last)
        let held = try Base64.decode(try #require(await mac.account.local!.backupKey))
        let writeVerifier = Versions.writeFields(held, replacing: nil, "alice").writeVerifier
        server.inject("alice", FakeServer.Version(publicKey: latest.publicKey, sealedKey: Base64.encode(Bytes.random(60)), deviceKeys: [:],
                                                  data: Base64.encode(Bytes.random(100)), writer: nil, signature: nil), writeVerifier)
        await server.settle()
        #expect(await mac.account.mode == .ready)
        #expect(await mac.account.alert == .untrustedBackup)
        // The newest version is the account's again: the recovery key opens it.
        let newest = try #require(server.user("alice").backups.last)
        #expect(newest.version == latest.version + 2)
        let backupKey = try VaultSeal.open(newest.sealedKey, recovery, "alice")
        let current = try keyId_(newest.publicKey)
        #expect(try Rings.openRing(newest.data, backupKey, "alice", newest.version, current).userId == "alice")
    }

    @Test("says so when a write of its own finds a version it can't check, as well as writing over it")
    func saysSoWhenItsWriteFindsAVersionItCantCheck() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let pc = Computer(server, "Bob's PC")
        try await pc.signIn("bob")
        await server.settle()
        // The Mac hears of Carol and writes her down; while that write is on its way, a version it
        // can't check lands first (from something holding the backup key). Its write is refused (409),
        // and the retry writes over that version.
        server.dm("dm-ac", "alice", "carol")
        server.holdWrites("alice")
        let carol = Computer(server, "Carol's PC")
        try await carol.signIn("carol")
        try await server.writesWaiting(1)
        let latest = try #require(server.user("alice").backups.last)
        let held = try Base64.decode(try #require(await mac.account.local!.backupKey))
        let writeVerifier = Versions.writeFields(held, replacing: nil, "alice").writeVerifier
        server.inject("alice", FakeServer.Version(publicKey: latest.publicKey, sealedKey: Base64.encode(Bytes.random(60)), deviceKeys: [:],
                                                  data: Base64.encode(Bytes.random(100)), writer: nil, signature: nil), writeVerifier)
        server.releaseWrites()
        await server.settle()
        let newest = try #require(server.user("alice").backups.last)
        let alert = await mac.account.alert
        let deviceId = await mac.account.local!.deviceId
        #expect(alert == .untrustedBackup)
        #expect(newest.writer == deviceId)
        #expect(newest.version == latest.version + 2)
    }

    @Test("won't write over versions it can't check when some between are gone")
    func wontWriteOverVersionsWhenSomeBetweenAreGone() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let win = Computer(server, "Windows")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await win.signIn("alice")
        _ = try await win.account.unlock(vaultKey: recovery)
        win.goOffline()
        // While Windows is away, Mac replaces the recovery key (a new backup key, signed by Mac)
        // and nine more versions follow: the server keeps the newest eight.
        try await rewrite(mac)
        // Written by something holding the backup key (a session alone can't write).
        let held = try Base64.decode(try #require(await mac.account.local!.backupKey))
        let writeVerifier = Versions.writeFields(held, replacing: nil, "alice").writeVerifier
        for _ in 0..<9 {
            let latest = try #require(server.user("alice").backups.last)
            server.inject("alice", FakeServer.Version(publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys: latest.deviceKeys,
                                                      data: Base64.encode(Bytes.random(100)), writer: nil, signature: nil), writeVerifier)
        }
        let before = server.user("alice").backups.count
        try await win.signIn("alice")
        // It can't tell the newer versions from forgeries: it keeps its keys and writes nothing.
        #expect(await win.account.mode == .ready)
        #expect(await win.account.alert == .untrustedBackup)
        #expect(server.user("alice").backups.count == before)
    }

    @Test("counts a version as written when only the answer was lost")
    func countsAVersionWhoseAnswerWasLost() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        try await mac.signIn("alice")
        let lose = Locked(true)
        server.wrapAPI = { _, honest in
            PatchedAPI(honest, putKeyBackup: { write, grant in
                let answer = try await honest.putKeyBackup(write, grant: grant)
                if lose.read({ $0 }) {
                    lose.write { $0 = false }
                    // What a fetch that never got its answer throws.
                    throw URLError(.networkConnectionLost)
                }
                return answer
            })
        }
        try await mac.signIn("alice")
        await #expect(throws: Never.self) { try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil) }
        #expect(server.user("alice").backups.count == 1)
        #expect(await mac.account.mode == .ready)
    }

    @Test("reads a contact's keys one by one: a malformed one is skipped, the rest still work")
    func skipsAMalformedKey() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await mac.signIn("alice")
        try await pc.signIn("bob")
        let hello = try await pc.send(DM, "alice", "hello")
        let malformed = JSText.object([("kty", .string("EC")), ("crv", .string("P-256")), ("x", .string("AAAA")), ("y", .string("AAAA"))])
        server.user("bob").history[Base64.encode(malformed.utf8)] = FakeServer.Seen(firstSeen: "", lastSeen: "9")
        await mac.account.clearCaches()
        #expect(await mac.read(hello, "bob") == "hello")
    }

    @Test("announces a computer that joins on the account's other computers, not on itself")
    func announcesAJoiningComputerElsewhere() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        let win = Computer(server, "Windows")
        try await win.signIn("alice")
        _ = try await win.account.unlock(vaultKey: recovery)
        await server.settle()
        let onMac = await mac.account.joined.map(\.name)
        let onWin = await win.account.joined.map(\.name)
        #expect(onMac == ["Windows"])
        #expect(onWin == [])
        await mac.account.dismissJoined()
        #expect(await mac.account.joined == [])
    }

    @Test("sets up only with an approval for the key it sets up with")
    func setsUpOnlyWithAnApprovalForItsKey() async throws {
        let server = setting()
        server.requireSetupApproval = true
        let mac = Computer(server, "Mac")
        try await mac.signIn("alice")
        await #expect(throws: DMKeyError.approvalNeeded) { try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil) }
        let keyId = try await mac.account.prepareSetup()
        let other = server.approve("alice", KeyChange(action: .setup, keyId: String(repeating: "k", count: 43)))
        await #expect(throws: DMKeyError.approvalNeeded) { try await mac.account.setUp(vaultKey: newVaultKey(), grant: other) }
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: server.approve("alice", KeyChange(action: .setup, keyId: keyId)))
        #expect(await mac.account.mode == .ready)
        #expect(try keyId_(try #require(server.user("alice").current)) == keyId)
    }

    @Test("warns when someone who wasn't set up sets up under a key never seen for them")
    func warnsOfASetUpUnderAKeyNeverSeen() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let pc = Computer(server, "Bob's PC")
        try await pc.signIn("bob")
        try await mac.send(DM, "bob", "hi")
        // Bob sets up keeping the key Alice knew: nothing to say.
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        await server.settle()
        #expect(await mac.account.notices.isEmpty)
        // Carol, not set up, is set up under a key Alice never saw for her.
        server.dm("dm-ac", "alice", "carol")
        let carol = Computer(server, "Carol's PC")
        try await carol.signIn("carol")
        try await mac.send("dm-ac", "carol", "hi carol")
        let wire = Keys.toWire(Rings.newStoredKey().publicKey)
        let carolRows = server.user("carol")
        carolRows.history[wire] = FakeServer.Seen(firstSeen: "", lastSeen: "")
        carolRows.current = wire
        carolRows.backups.append(KeyBackup(version: 1, publicKey: wire, sealedKey: "c2VhbGVk", deviceKeys: [:], data: "ZGF0YQ==", createdAt: "",
                                           writer: nil, signature: nil))
        await mac.account.theirKeyChanged("carol")
        #expect(await mac.account.notices["carol"]?.kind == .changed)
    }

    @Test("after a restart reads with the keys it has, and fetches them again before sending")
    func readsWithItsKeysAfterARestartAndFetchesBeforeSending() async throws {
        let server = setting()
        server.wrapAPI = { _, honest in SpiedAPI(honest) }
        let mac = Computer(server, "Mac")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let pc = Computer(server, "Bob's PC")
        try await pc.signIn("bob")
        let hello = try await pc.send(DM, "alice", "hello")
        #expect(await mac.read(hello, "bob") == "hello")
        // It starts again and can't reach the server (its session was signed out with its removal, say).
        try await mac.account.start()
        let fetches = try #require(mac.api as? SpiedAPI)
        fetches.spy(.getPublicKeys)
        fetches.reject(.getPublicKeys, with: APIError(status: 401, body: .object([:])))
        #expect(await mac.read(hello, "bob") == "hello")
        // Sending fetches Bob's keys again first.
        await #expect(throws: APIError.self) { try await mac.send(DM, "bob", "hi") }
        #expect(fetches.calls(.getPublicKeys) == 1)
    }

    @Test("passes over shares longer than any this app makes, and the longest it makes fits")
    func passesOverSharesTooLong() async throws {
        let keys = (0..<256).map { _ in JSText.string(Base64.encode(Bytes.random(32))) }
        let sealed = try Seal.seal(SymmetricKey(data: Bytes.random(32)), JSText.object([("keys", .array(keys))]).utf8,
                                   Bytes.aad("flux-dm-reshare-v1", "dm", "alice", "k"))
        #expect(sealed.utf16.count <= Shares.maxShareLength)
        let server = setting()
        server.wrapAPI = { _, honest in SpiedAPI(honest) }
        let mac = Computer(server, "Mac")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let pc = Computer(server, "Bob's PC")
        try await pc.signIn("bob")
        try await mac.send(DM, "bob", "hi")
        await server.settle()
        try await pc.api.shareKeys(DM, data: Base64.encode(Bytes.random(Shares.maxShareLength)))
        let keyFetches = try #require(mac.api as? SpiedAPI)
        keyFetches.spy(.getPublicKeys)
        #expect(try await mac.account.receiveShares(DM, "bob") == false)
        #expect(keyFetches.calls(.getPublicKeys) == 0)
    }

    @Test("tries each key share once, in one pass at a time per conversation")
    func triesEachShareOnce() async throws {
        let server = setting()
        server.wrapAPI = { _, honest in SpiedAPI(honest) }
        let mac = Computer(server, "Mac")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let pc = Computer(server, "Bob's PC")
        try await pc.signIn("bob")
        try await mac.send(DM, "bob", "hi")
        await server.settle()
        for _ in 0..<3 { try await pc.api.shareKeys(DM, data: Base64.encode(Bytes.random(64))) }
        let spied = try #require(mac.api as? SpiedAPI)
        spied.spy(.getKeyShares)
        spied.spy(.getPublicKeys)
        // Four dm_key_share events at once: the pass running and one after it.
        let account = mac.account!
        try await withThrowingTaskGroup(of: Bool.self) { group in
            for _ in 1...4 { group.addTask { try await account.receiveShares(DM, "bob") } }
            for try await _ in group {}
        }
        #expect(spied.calls(.getKeyShares) <= 2)
        // Nothing new since: nothing is tried, nor are Bob's keys fetched again.
        spied.spy(.getKeyShares)
        spied.spy(.getPublicKeys)
        #expect(try await mac.account.receiveShares(DM, "bob") == false)
        let fetched = (shareFetches: spied.calls(.getKeyShares), keyFetches: spied.calls(.getPublicKeys))
        #expect(fetched.shareFetches == 1)
        #expect(fetched.keyFetches == 0)
    }

    @Test("keeps what it learns about someone while it restarts")
    func keepsWhatItLearnsWhileItRestarts() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let store = GatedStore()
        mac.idb = store
        let pc = Computer(server, "Bob's PC")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await pc.signIn("bob")
        await server.settle()
        let inRing = await mac.account.ring?.contacts["bob"]
        let pending = await mac.account.local!.contacts["bob"]
        #expect((inRing ?? pending)?.setUp == false)
        // The Mac starts again (a new gateway connection). Its record is read, and before the start
        // goes on with it, Bob sets up and the Mac hears so: that he did must survive the restart.
        let gate = Gate()
        try store.hold("alice")
        let account = mac.account!
        // start(), which is serial { startNow() }, held where it begins (just before the read).
        let restart = Task { try await account.serial { await gate.wait(); try await account.startNow() } }
        try await Task.sleep(for: .milliseconds(50))
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        // (Not settle(): the Mac's own backup event waits behind the held start.)
        try await Task.sleep(for: .milliseconds(200))
        gate.release()
        try await restart.value
        // Right after the restart, before anything reads the record again.
        let kept = { () async -> ContactKey? in
            let local = await account.local!
            return local.contacts["bob"] ?? local.ring?.contacts["bob"]
        }
        #expect(await kept()?.setUp == true)
        await server.settle()
        #expect(await kept()?.setUp == true)
    }

    @Test("refuses a public key that isn't a point on P-256, as the server does")
    func refusesAKeyOffTheCurve() async throws {
        let server = setting()
        let zeros = String(repeating: "A", count: 43)
        let bad = Base64.encode(JSText.object([("kty", .string("EC")), ("crv", .string("P-256")), ("x", .string(zeros)), ("y", .string(zeros))]).utf8)
        await #expect(throws: APIError.self) { try await server.apiFor("bob").setPublicKey(bad) }
        #expect(server.user("bob").history.isEmpty)
    }

    @Test("waits for the person here when another of their computers accepted someone's new key")
    func waitsForThePersonHereWhenAnotherComputerAccepted() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Laptop")
        let pc = Computer(server, "Bob's PC")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        _ = try await laptop.account.unlock(vaultKey: recovery)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await mac.send(DM, "bob", "hi")
        await server.settle()
        // While the Mac is asleep, Bob starts over and Alice accepts his new key on her laptop.
        mac.goOffline()
        pc.clearData()
        try await pc.signIn("bob")
        _ = try await pc.account.startOver(grant: server.approve("bob"))
        await server.settle()
        #expect(try await laptop.account.acknowledge("bob") == true)
        await server.settle()
        // The Mac takes the laptop's version, but not that acceptance: it says Bob's key changed, and
        // sends nothing to him until Alice accepts it there too.
        try await mac.signIn("alice")
        let notice = await mac.account.notices["bob"]
        #expect(notice?.kind == .changed)
        #expect(notice?.contact.publicKey == server.user("bob").current)
        await #expect(throws: DMKeyError.sendHeld) { try await mac.send(DM, "bob", "to the new key?") }
        #expect(try await mac.account.acknowledge("bob") == true)
        let sent = try await mac.send(DM, "bob", "accepted here too")
        #expect(await pc.read(sent, "alice") == "accepted here too")
    }

    @Test("sends a set-up person v2, which names its sender, keys and id, and a 0.6 app v1")
    func sendsV2ToTheSetUpAndV1ToA06App() async throws {
        let server = setting()
        server.dm("dm-ac", "alice", "carol")
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Laptop")
        let pc = Computer(server, "Bob's PC")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        _ = try await laptop.account.unlock(vaultKey: recovery)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let carol = App06(server, MemoryDMKeyStore(), "carol")
        try await carol.start()
        let toBob = try await mac.send(DM, "bob", "to Bob")
        #expect(DMMessageCrypto.header(toBob.ciphertext) == MessageHeader(
            id: toBob.id, from: try keyId_(try #require(server.user("alice").current)), to: try keyId_(try #require(server.user("bob").current)),
            setUp: true))
        #expect(await pc.read(toBob, "alice") == "to Bob")
        #expect(await laptop.read(toBob, "bob") == "to Bob")
        let fromBob = try await pc.send(DM, "alice", "from Bob")
        #expect(await mac.read(fromBob, "bob") == "from Bob")
        // Carol's 0.6 app reads v1 only: the text, after the set-up mark (invisible characters).
        let toCarol = try await mac.send("dm-ac", "carol", "to Carol")
        #expect(DMMessageCrypto.header(toCarol.ciphertext) == nil)
        #expect(try await carol.read(toCarol, "alice") == "\(SetUpMark.mark("alice"))to Carol")
        // Delivered under another id it is a copy; said to be from Bob, it doesn't open.
        #expect(await pc.read(delivered(toBob, id: "m-elsewhere"), "alice") == DMText.copied)
        #expect(await pc.read(delivered(toBob, senderId: "bob"), "alice").hasPrefix("[encrypted message"))
    }

    @Test("doesn't show a message sealed with a key of hers dated after a removal replaced it, on any computer that saw the removal; earlier ones still read")
    func hidesAMessageSealedWithAKeyDatedAfterItsRemoval() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let win = Computer(server, "Windows")
        let laptop = Computer(server, "Laptop")
        let pc = Computer(server, "Bob's PC")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        for c in [win, laptop] {
            try await c.signIn("alice")
            _ = try await c.account.unlock(vaultKey: recovery)
        }
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let before = try await pc.send(DM, "alice", "before the removal")
        await server.settle()
        // What a removed laptop keeps: the account key of the time.
        let ring = try #require(await laptop.account.ring)
        var old: StoredKey?
        for k in ring.keys where try Rings.storedKeyId(k) == ring.current { old = k }
        guard let old else { throw FakeError("the laptop holds the account key") }
        let laptopId = try #require(await laptop.account.local).deviceId
        _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice"))
        await server.settle()
        // A message to the old key, dated after the removal: made with the laptop's copy of it.
        let bob = try #require(server.user("bob").current)
        let pair = try DMMessageCrypto.deriveKey(try Keys.importPrivate(old.privateKey), try Keys.importPublic(try #require(Keys.parseWire(bob))),
                                                 dmChannelId: DM)
        let id = DMMessageCrypto.newMessageId()
        let forged = try server.sendDm("bob", DM, try DMMessageCrypto.encryptV2(
            "from the laptop, as Bob", pair, MessageContext(dmChannelId: DM, senderId: "bob"),
            MessageHeader(id: id, from: try keyId_(bob), to: ring.current, setUp: true)), 1, id: id)
        // The Mac, which removed it, and Windows, which saw the removal, don't show it; both read Bob's
        // earlier message as before.
        for c in [mac, win] {
            #expect(await c.read(forged, "bob") == DMText.afterReplaced)
            #expect(await c.read(before, "bob") == "before the removal")
        }
    }

    @Test("goes on past a server gone back: Alice sends with her newer key and offers to put it back, Bob seals to the key he accepted, not the older one named again")
    func goesOnPastAServerGoneBack() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Laptop")
        let pc = Computer(server, "Bob's PC")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        _ = try await laptop.account.unlock(vaultKey: recovery)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await mac.send(DM, "bob", "hi")
        try await pc.send(DM, "alice", "hi back")
        await server.settle()
        let alice = server.user("alice")
        let snapshot = Rows(alice)
        let laptopId = try #require(await laptop.account.local).deviceId
        _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice"))
        await server.settle()
        #expect(try await pc.account.acknowledge("alice") == true)
        let newKey = try #require(await mac.account.ring).current
        // The server's database goes back to before the removal.
        snapshot.put(alice)
        alice.removedDevices = []
        try await mac.signIn("alice")
        try await pc.signIn("bob")
        #expect(await mac.account.alert == .serverBehind)
        await #expect(throws: DMKeyError.serverBehind) { try await rewrite(mac) }
        // Bob isn't asked to take Alice's older key back, and seals to the one he accepted.
        let toAlice = try await pc.send(DM, "alice", "to your new key")
        #expect(await pc.account.notices["alice"] == nil)
        #expect(DMMessageCrypto.header(toAlice.ciphertext)?.to == newKey)
        #expect(await mac.read(toAlice, "bob") == "to your new key")
        // Re-sharing to Bob isn't refused either, as sending isn't (it was, as out of date).
        await #expect(throws: Never.self) { _ = try await mac.account.reshare(DM, "bob") }
        // Putting the Mac's version back removes the laptop again; then Alice writes as before.
        #expect(try await mac.account.restoreChange() == KeyChange(action: .remove, deviceId: laptopId, keyId: newKey))
        try await mac.account.restoreServer(grant: server.approve("alice"))
        await server.settle()
        #expect(await mac.account.alert == nil)
        #expect(try keyId_(try #require(alice.current)) == newKey)
        #expect(try await rewrite(mac) == true)
    }

    @Test("never offers Bob a key of Alice's his computer saw her move on from, though he never accepted it: a server gone back to it changes nothing (review 9)")
    func neverOffersAKeyHeSawHerMoveOnFrom() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await mac.send(DM, "bob", "hi")
        try await pc.send(DM, "alice", "hi back")
        await server.settle()
        let alice = server.user("alice")
        // Alice's key changes (a rotation): Bob is shown it, and doesn't take it yet.
        _ = await mac.account.prepareKeyChange()
        _ = try await mac.account.rotateKey(grant: server.approve("alice"))
        await server.settle()
        let shown = try #require(await mac.account.ring).current
        #expect(await pc.account.notices["alice"]?.contact.keyId == shown)
        let snapshot = Rows(alice)
        // It changes again before he does (she removes a computer, say); he accepts the newest.
        _ = await mac.account.prepareKeyChange()
        _ = try await mac.account.rotateKey(grant: server.approve("alice"))
        await server.settle()
        let newest = try #require(await mac.account.ring).current
        #expect(await pc.account.notices["alice"]?.contact.keyId == newest)
        #expect(try await pc.account.acknowledge("alice", keyId: newest) == true)
        // The server goes back to the key he was shown: not offered, and he seals to the one he took.
        snapshot.put(alice)
        try await pc.signIn("bob")
        #expect(try keyId_(try #require(alice.current)) == shown)
        #expect(await pc.account.notices["alice"] == nil)
        let sent = try await pc.send(DM, "alice", "to your newest key")
        #expect(DMMessageCrypto.header(sent.ciphertext)?.to == newest)
        #expect(await mac.read(sent, "bob") == "to your newest key")
    }

    @Test("takes a removal only from an approved key change: a member's ordinary write that lists a computer as removed changes nothing, on a walk or a first look")
    func takesARemovalOnlyFromAnApprovedKeyChange() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "PC")
        let laptop = Computer(server, "Stolen laptop")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        for c in [pc, laptop] {
            try await c.signIn("alice")
            _ = try await c.account.unlock(vaultKey: recovery)
        }
        try await mac.signIn("alice")
        let pcId = try #require(await pc.account.local).deviceId
        var ring = try #require(await laptop.account.ring)
        ring.devices = ring.devices.filter { $0.id != pcId }
        ring.removedDevices = [pcId]
        #expect(try await ordinaryWrite(laptop, ring) == true)
        // A walk (the Mac, online, hears of the version): it keeps the PC, takes no removal, and says
        // the backup was tampered with.
        #expect(await mac.account.alert == .tampered)
        #expect(await mac.account.local!.removedDevices ?? [] == [])
        #expect(await mac.account.ring!.devices.contains { $0.id == pcId })
        // A first look at that version (a new computer, by the recovery key): the same.
        let fresh = Computer(server, "New computer")
        try await fresh.signIn("alice")
        #expect(try await fresh.account.unlock(vaultKey: recovery) == .ok)
        #expect(await fresh.account.local!.removedDevices ?? [] == [])
        #expect(await fresh.account.ring?.devices.contains { $0.id == pcId } == true)
        // Removing the laptop, with its approval, is the removal: the PC stays in and keeps reading.
        let laptopId = try #require(await laptop.account.local).deviceId
        _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice"))
        await server.settle()
        try await pc.signIn("alice")
        #expect(await pc.account.mode == .ready)
        #expect(await pc.account.local!.removedDevices == [laptopId])
    }

    @Test("doesn't take a server whose copy names a key it never held for one gone back: it sends nothing, writes nothing and offers its recovery key, not Put mine back")
    func doesntTakeACopyNamingAKeyItNeverHeld() async throws {
        let w = try await pcOffItsLine()
        let (server, mac, pc, alice, newRecovery) = (w.server, w.mac, w.pc, w.alice, w.newRecovery)
        #expect(await pc.account.alert == .untrustedBackup)
        #expect(try await pc.account.restoreChange() == nil)
        await expectThrows(matching: "newer encryption key") { try await pc.send(DM, "bob", "from the PC") }
        await expectThrows(matching: "can't check") { try await rewrite(pc) }
        await #expect(throws: DMKeyError.cantPutBack) { try await pc.account.restoreServer(grant: server.approve("alice")) }
        // Its recovery key (the removal's) brings it in, by a rotation: off its own line, the PC can't
        // tell that key from one the account moved on from on a line the server hides from it, so it
        // seals nothing with it (the vault key the server hands it may be a retired one).
        #expect(try await pc.account.unlock(vaultKey: newRecovery) == .failed(.stale, replacedAt: nil))
        _ = await pc.account.prepareKeyChange()
        let next = try #require(await pc.account.preparedVaultKey)
        // The Mac writes meanwhile (it meets Dave), and its write goes in first: the PC's is refused
        // (409), and it tries again from the Mac's with the same approval (the server takes an
        // approval only with the write it approves).
        server.holdWrites("alice")
        server.dm("dm-a-dave", "alice", "dave")
        try await Computer(server, "Dave's PC").signIn("dave")
        let macAccount = mac.account!
        let macWrites = Task { try await macAccount.safetyCodeFor("dave") }
        try await server.writesWaiting(1)
        let conflicts = server.conflicts
        let pcAccount = pc.account!
        let grant = server.approve("alice")
        let rejoined = Task { try await pcAccount.rejoin(vaultKey: newRecovery, grant: grant) }
        try await server.writesWaiting(2)
        server.releaseWrites()
        _ = try await macWrites.value
        // Still off its own line on the retry: it joined by the rotation, sealed with the new vault key.
        #expect(try await rejoined.value == next)
        await server.settle()
        #expect(server.conflicts > conflicts)
        let pcCurrent = await pc.account.ring?.current
        let macCurrent = await mac.account.ring?.current
        #expect(pcCurrent == macCurrent)
        #expect(macCurrent == (try keyId_(try #require(alice.current))))
        let latest = try #require(alice.backups.last)
        let opens = { (vault: String) in VaultSeal.opens(latest.sealedKey, vault, "alice") }
        #expect(opens(newRecovery) == false)
        #expect(opens(next) == true)
    }

    @Test("a rejoin whose retry finds the latest back on its own line joins without the rotation, and hands no vault key to put in the vault")
    func aRejoinBackOnItsOwnLineJoinsWithoutTheRotation() async throws {
        let w = try await pcOffItsLine()
        let (server, pc, alice, newRecovery, ownLine) = (w.server, w.pc, w.alice, w.newRecovery, w.ownLine)
        #expect(try await pc.account.unlock(vaultKey: newRecovery) == .failed(.stale, replacedAt: nil))
        _ = await pc.account.prepareKeyChange()
        let next = try #require(await pc.account.preparedVaultKey)
        // The rotation's write is refused (409): meanwhile the server came back to the PC's own line (its
        // version, then the Mac's removal), which the retry finds.
        let ownLatest = try #require(ownLine.backups.last).version
        let api = try #require(pc.api as? SpiedAPI)
        let put = api.honest
        let refused = Locked(0)
        api.replacePutKeyBackup { write, grant in
            let first = refused.read { $0 } == 0
            refused.write { $0 += 1 }
            if first {
                ownLine.put(alice)
                throw FakeServer.apiError(409, "The key backup changed meanwhile", ["version": .number(Double(ownLatest))])
            }
            return try await put.putKeyBackup(write, grant: grant)
        }
        // Nothing sealed with the new vault key: rejoin answers nil, so the app leaves the vault as it is.
        #expect(try await pc.account.rejoin(vaultKey: newRecovery, grant: server.approve("alice")) == nil)
        await server.settle()
        #expect(refused.read { $0 } > 0)
        // It joined as unlock does: the removal's key, which the vault's key still opens.
        #expect(alice.current == ownLine.current)
        #expect(await pc.account.ring?.current == (try keyId_(try #require(alice.current))))
        let latest = try #require(alice.backups.last)
        let opens = { (vault: String) in VaultSeal.opens(latest.sealedKey, vault, "alice") }
        #expect(opens(newRecovery) == true)
        #expect(opens(next) == false)
        // Its write followed its own line's latest (the removal).
        #expect(latest.writer == (await pc.account.local?.deviceId))
        #expect(latest.version == ownLatest + 1)
        // So a new computer still joins with the vault's key.
        let fresh = Computer(server, "New PC")
        try await fresh.signIn("alice")
        #expect(try await fresh.account.unlock(vaultKey: newRecovery) == .ok)
    }

    @Test("shows a contact's v1 message sealed to a replaced key only while they aren't set up: not one from a set-up contact, nor one from the account itself")
    func hidesV1MessagesToAReplacedKeyFromTheSetUp() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Laptop")
        let pc = Computer(server, "Bob's PC")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        _ = try await laptop.account.unlock(vaultKey: recovery)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await mac.send(DM, "bob", "hi")
        await server.settle()
        let ring = try #require(await laptop.account.ring)
        var old = ring.keys[0]
        for k in ring.keys where try Rings.storedKeyId(k) == ring.current { old = k }
        let laptopId = try #require(await laptop.account.local).deviceId
        _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice"))
        await server.settle()
        // With the old key, and a server that stores what it likes: v1 messages as Bob's and as Alice's.
        let bobWire = try #require(server.user("bob").current)
        let bobKey = try Keys.importPublic(try #require(Keys.parseWire(bobWire)))
        let pair = try DMMessageCrypto.deriveKey(try Keys.importPrivate(old.privateKey), bobKey, dmChannelId: DM)
        let asBob = try server.sendDm("bob", DM, try DMMessageCrypto.encrypt("it's Bob, v1", pair))
        let asAlice = try server.sendDm("alice", DM, try DMMessageCrypto.encrypt("it's Alice, v1", pair))
        let shown = (asBob: await mac.read(asBob, "bob"), asAlice: await mac.read(asAlice, "bob"))
        #expect(shown.asBob == DMText.afterReplaced)
        #expect(shown.asAlice == DMText.afterReplaced)
    }

    @Test("keeps what it announced until the person dismisses it, and after a removal names the computers that joined while the removed one was in")
    func keepsWhatItAnnouncedUntilDismissed() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Stolen laptop")
        let thief = Computer(server, "Thief's machine")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        _ = try await laptop.account.unlock(vaultKey: recovery)
        try await mac.signIn("alice")
        await mac.account.dismissJoined()
        try await thief.signIn("alice")
        try await joinWithBackupKey(thief, laptop)
        await server.settle()
        // A restart keeps the notice, until the person dismisses it.
        try await mac.signIn("alice")
        #expect(await mac.account.joined.map(\.name) == ["Thief's machine"])
        await mac.account.dismissJoined()
        try await mac.signIn("alice")
        #expect(await mac.account.joined == [])
        // Removing the laptop names the computer that joined while it was in, across a restart too.
        let laptopId = try #require(await laptop.account.local).deviceId
        _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice"))
        await server.settle()
        try await mac.signIn("alice")
        let joinedWhile = await mac.account.joinedWhile
        #expect(joinedWhile?.removed == "Stolen laptop")
        #expect(joinedWhile?.devices.map(\.name) == ["Thief's machine"])
        await mac.account.dismissJoinedWhile()
        try await mac.signIn("alice")
        #expect(await mac.account.joinedWhile == nil)
    }

    @Test("pins, when a message says its sender set up, the key it was sealed with: not a key the server swapped in meanwhile, which waits for the person")
    func pinsTheKeyAMessageWasSealedWith() async throws {
        let server = setting()
        let swapped = Locked<String?>(nil)
        // To Alice only, once it chooses: Bob isn't set up, and his key is the server's.
        server.wrapAPI = { userId, honest in
            guard userId == "alice" else { return honest }
            return PatchedAPI(honest, getPublicKeys: { id in
                let real = try await honest.getPublicKeys(id)
                guard id == "bob", let key = swapped.read({ $0 }) else { return real }
                return PublicKeyHistory(current: key, setUp: false, keys: [.init(publicKey: key)] + real.keys)
            })
        }
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await pc.signIn("bob")
        let hi = try await pc.send(DM, "alice", "hi")
        #expect(await mac.read(hi, "bob") == "hi")
        let bobKey = try keyId_(try #require(server.user("bob").current))
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let swappedIn = Keys.toWire(Rings.newStoredKey().publicKey)
        swapped.write { $0 = swappedIn }
        await mac.account.theirKeyChanged("bob")
        // Bob's message says he set up, sealed with his own key: that one is pinned, and the server's waits.
        let setUp = try await pc.send(DM, "alice", "I set up")
        #expect(await mac.read(setUp, "bob") == "I set up")
        let pending = await mac.account.local!.contacts["bob"]
        let inRing = await mac.account.ring?.contacts["bob"]
        let entry = pending ?? inRing
        #expect(entry?.keyId == bobKey)
        #expect(entry?.setUp == true)
        #expect(await mac.account.notices["bob"]?.kind == .changed)
        await #expect(throws: DMKeyError.sendHeld) { try await mac.send(DM, "bob", "the door code") }
    }

    @Test("puts back, with a start-over approval, a start over that a restore lost: the server named the key started over from, which this computer saw replaced")
    func putsBackAStartOverARestoreLost() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let bob = Computer(server, "Bob")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await bob.signIn("bob")
        try await bob.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await mac.send(DM, "bob", "hi")
        let alice = server.user("alice")
        let before = Rows(alice)
        let sessions = server.saveSessions()
        // The Mac is lost with its recovery key; Alice starts over on a new PC.
        let pc = Computer(server, "PC")
        try await pc.signIn("alice")
        _ = try await pc.account.startOver(grant: server.approve("alice"))
        let started = try #require(await pc.account.ring).current
        // The server's database goes back to before that; Alice signs in again.
        before.put(alice)
        server.restoreSessions(sessions)
        try await pc.signIn("alice")
        #expect(await pc.account.alert == .serverBehind)
        let refused = await #expect(throws: DMKeyError.self) { try await pc.send(DM, "bob", "lost?") }
        #expect({ if case .notSealed = refused { true } else { false } }(), "\(String(describing: refused))")
        // Put mine back, as the alert offers: a start-over approval, for the key it started over to.
        let change = try await pc.account.restoreChange()
        #expect(change == KeyChange(action: .startOver, keyId: started))
        let wanted = try #require(change)
        try await pc.account.restoreServer(grant: server.approve("alice", wanted))
        await server.settle()
        #expect(await pc.account.alert == nil)
        #expect(try keyId_(try #require(alice.current)) == started)
        await bob.account.theirKeyChanged("alice")
        _ = try await bob.account.acknowledge("alice")
        let back = try await pc.send(DM, "bob", "back")
        #expect(await bob.read(back, "alice") == "back")
    }

    @Test("keeps, when a computer joins, the keys of theirs it read and sent with before: it takes the account's key for them and still reads its own earlier message")
    func keepsTheKeysItReadAndSentWithWhenItJoins() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Laptop")
        let pc = Computer(server, "Bob's PC")
        let bobLaptop = Computer(server, "Bob's laptop")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        _ = try await laptop.account.unlock(vaultKey: recovery)
        try await pc.signIn("bob")
        // Bob's PC meets Alice under her first key, then sleeps through her key change.
        let hi = try await pc.send(DM, "alice", "hi")
        #expect(await mac.read(hi, "bob") == "hi")
        let met = try keyId_(try #require(server.user("alice").current))
        pc.goOffline()
        let laptopId = try #require(await laptop.account.local).deviceId
        _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice"))
        await server.settle()
        // Bob's laptop, before his account sets up, meets her new key and writes to her.
        try await bobLaptop.signIn("bob")
        let early = try await bobLaptop.send(DM, "alice", "from the laptop, early")
        #expect(await bobLaptop.read(early, "alice") == "from the laptop, early")
        // Bob's PC sets his account up, with Alice's key as it met her.
        let bobRecovery = newVaultKey()
        try await pc.account.setUp(vaultKey: bobRecovery, grant: nil)
        await server.settle()
        // The laptop joins: it takes the account's entry for Alice, and its own message still reads.
        try await bobLaptop.signIn("bob")
        #expect(try await bobLaptop.account.unlock(vaultKey: bobRecovery) == .ok)
        let pending = await bobLaptop.account.local?.contacts["alice"]
        let inRing = await bobLaptop.account.ring?.contacts["alice"]
        #expect((pending ?? inRing)?.keyId == met)
        #expect(await bobLaptop.read(early, "alice") == "from the laptop, early")
    }

    @Test("accepts the key whose code the person compared when no change waits: after a server that swapped a key in at first sight is honest again, the codes matching moves Alice to Bob's own")
    func acceptsTheComparedKeyWhenNoChangeWaits() async throws {
        let server = setting()
        let swapped = Locked<String?>(nil)
        // To Alice only, while it chooses: Bob set up, under the server's key.
        server.wrapAPI = { userId, honest in
            guard userId == "alice" else { return honest }
            return PatchedAPI(honest, getPublicKeys: { id in
                let real = try await honest.getPublicKeys(id)
                guard id == "bob", let key = swapped.read({ $0 }) else { return real }
                return PublicKeyHistory(current: key, setUp: true, keys: [.init(publicKey: key)] + real.keys)
            })
        }
        let pc = Computer(server, "Bob's PC")
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let bobKey = try keyId_(try #require(server.user("bob").current))
        // Alice first sees Bob through the lie: his key is taken on trust (todo.md).
        let lie = Keys.toWire(Rings.newStoredKey().publicKey)
        swapped.write { $0 = lie }
        let mac = Computer(server, "Mac")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let fooled = try await mac.send(DM, "bob", "first")
        #expect(DMMessageCrypto.header(fooled.ciphertext)?.to == (try keyId_(lie)))
        // The server is honest again. Bob's own key looks like an older one of his here, so no change
        // waits, and Alice goes on sealing to the server's.
        swapped.write { $0 = nil }
        await mac.account.theirKeyChanged("bob")
        #expect(await mac.account.notices["bob"] == nil)
        let stillNot = try await mac.send(DM, "bob", "still not to you")
        #expect(await pc.read(stillNot, "alice") != "still not to you")
        // The code she reads to Bob is for his own key, and it matches his: saying so accepts it.
        let shown = try await mac.account.safetyCodeFor("bob")
        #expect(shown?.keyId == bobKey)
        #expect(try await mac.account.acknowledge("bob", keyId: bobKey, verified: true) == true)
        let pending = await mac.account.local!.contacts["bob"]
        let inRing = await mac.account.ring?.contacts["bob"]
        let entry = pending ?? inRing
        #expect(entry?.keyId == bobKey)
        #expect(entry?.verified == true)
        let nowToYou = try await mac.send(DM, "bob", "now to you")
        #expect(await pc.read(nowToYou, "alice") == "now to you")
        // Without having compared that code, nothing changes.
        let never = try keyId_(Keys.toWire(Rings.newStoredKey().publicKey))
        #expect(try await mac.account.acknowledge("bob", keyId: never, verified: true) == false)
    }

    @Test("says it set up inside a v1 message to someone the server says isn't, and a 0.6 app reads the text as written")
    func saysItSetUpInsideAV1Message() async throws {
        let server = setting()
        // To Bob, Alice never set up.
        server.wrapAPI = { userId, honest in
            guard userId == "bob" else { return honest }
            return PatchedAPI(honest, getPublicKeys: { id in
                var history = try await honest.getPublicKeys(id)
                if id == "alice" { history.setUp = false }
                return history
            })
        }
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        // Bob, told Alice isn't set up, writes v1; Alice, knowing Bob is, writes v2.
        let fromBob = try await pc.send(DM, "alice", "hi")
        #expect(DMMessageCrypto.header(fromBob.ciphertext) == nil)
        #expect(await mac.read(fromBob, "bob") == "hi")
        // Under the encryption, Bob's text starts with the set-up mark: what a 0.6 app of Alice's would
        // show (invisible characters, then the text), and what Alice's app strips.
        let pcRing = try #require(await pc.account.ring)
        var bobKey = pcRing.keys[0]
        for k in pcRing.keys where try Rings.storedKeyId(k) == pcRing.current { bobKey = k }
        let aliceWire = try #require(server.user("alice").current)
        let aliceKey = try Keys.importPublic(try #require(Keys.parseWire(aliceWire)))
        let pair = try DMMessageCrypto.deriveKey(try Keys.importPrivate(bobKey.privateKey), aliceKey, dmChannelId: DM)
        #expect(try DMMessageCrypto.decrypt(fromBob.ciphertext, pair) == "\(SetUpMark.mark("bob"))hi")
        // Bob's computer learns from Alice's (v2) message that she set up; his next one is v2.
        let hello = try await mac.send(DM, "bob", "hello")
        #expect(await pc.read(hello, "alice") == "hello")
        let pending = await pc.account.local!.contacts["alice"]
        let inRing = await pc.account.ring?.contacts["alice"]
        #expect((pending ?? inRing)?.setUp == true)
        let v2 = try await pc.send(DM, "alice", "v2 now")
        #expect(DMMessageCrypto.header(v2.ciphertext)?.setUp == true)
    }

    @Test("never sends with nor puts back an account key a computer it removed holds: removing it again, on a server gone back, writes its version back under new keys")
    func neverSendsWithAKeyARemovedComputerHolds() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Laptop")
        let bob = Computer(server, "Bob's PC")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        _ = try await laptop.account.unlock(vaultKey: recovery)
        try await bob.signIn("bob")
        await server.settle()
        let alice = server.user("alice")
        let before = Rows(alice)
        // The server's database goes back to `before`.
        let restore = {
            before.put(alice)
            alice.removedDevices = []
        }
        let laptopId = try #require(await laptop.account.local).deviceId
        _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice"))
        await server.settle()
        // A restore loses the removal; a new PC joins that copy and removes the Mac: the PC's new key
        // is sealed for the laptop too, as the copy has it.
        restore()
        try await mac.signIn("alice")
        let pc = Computer(server, "PC")
        try await pc.signIn("alice")
        #expect(try await pc.account.unlock(vaultKey: recovery) == .ok)
        _ = await pc.account.prepareKeyChange()
        let latest = try #require(await pc.account.preparedVaultKey)
        let macId = try #require(await mac.account.local).deviceId
        _ = try await pc.account.removeDevice(macId, grant: server.approve("alice"))
        await server.settle()
        let exposed = try keyId_(try #require(alice.current))
        #expect(alice.backups.last?.deviceKeys[laptopId] != nil)
        // Back with the newest recovery key, the Mac finds the laptop sealed again: it says so, and
        // sends nothing with that key, even once it takes it as its own.
        try await mac.signIn("alice")
        await #expect(throws: DMKeyError.removalLost) { _ = try await mac.account.unlock(vaultKey: latest) }
        try await mac.signIn("alice")
        #expect(await mac.account.alert == .removalLost)
        #expect(await mac.account.lostRemoval?.id == laptopId)
        #expect(await mac.account.ring?.current == exposed)
        await #expect(throws: DMKeyError.removalLost) { try await mac.send(DM, "bob", "the laptop would read this") }
        // The server goes back again: the Mac doesn't offer to put that key back, and won't.
        restore()
        try await mac.signIn("alice")
        #expect(await mac.account.alert == .removalLost)
        #expect(await mac.account.lostRemoval?.id == laptopId)
        #expect(try await mac.account.restoreChange() == nil)
        await #expect(throws: DMKeyError.removalLost) { try await mac.account.restoreServer(grant: server.approve("alice")) }
        #expect(try keyId_(try #require(alice.current)) != exposed)
        // Removing the laptop again puts the Mac's version back without it, under new keys. (No tamper
        // alert: the copy that dropped the laptop's removal seals the laptop again, which only a version
        // from before the removal does: a restore, which removal-lost is about.)
        _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice"))
        await server.settle()
        let now = try #require(alice.backups.last)
        let macCurrent = await mac.account.ring?.current
        #expect(try keyId_(try #require(alice.current)) == macCurrent)
        #expect(await mac.account.alert == nil)
        #expect(await mac.account.lostRemoval == nil)
        #expect(present(now.deviceKeys[laptopId]) == false)
        #expect(alice.removedDevices.contains(laptopId))
        #expect(macCurrent != exposed)
        // Bob takes her new key, as the person there does once they compare codes, and reads her.
        await bob.account.theirKeyChanged("alice")
        #expect(try await bob.account.acknowledge("alice") == true)
        let message = try await mac.send(DM, "bob", "after the laptop's removal")
        #expect(await bob.read(message, "alice") == "after the laptop's removal")
    }

    @Test("doesn't unlock back to an account key it saw replaced: after a restore from before its removal of the laptop, the older recovery key opens nothing on the Mac")
    func doesntUnlockBackToAReplacedKey() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Laptop")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        _ = try await laptop.account.unlock(vaultKey: recovery)
        await server.settle()
        let alice = server.user("alice")
        let snapshot = Rows(alice)
        let laptopId = try #require(await laptop.account.local).deviceId
        _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice"))
        await server.settle()
        let newKey = try #require(await mac.account.ring).current
        snapshot.put(alice)
        alice.removedDevices = []
        try await mac.signIn("alice")
        #expect(await mac.account.alert == .serverBehind)
        let result = try await mac.account.unlock(vaultKey: recovery)
        #expect({ if case .failed(.older, _) = result { true } else { false } }(), "\(result)")
        #expect(await mac.account.ring?.current == newKey)
    }

    @Test("takes someone as set up once a message of theirs says so, whatever the server says after")
    func takesSomeoneAsSetUpOnceAMessageSaysSo() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await pc.signIn("bob")
        // Bob hasn't set up: his message says so, and nothing is pinned.
        let before = try await pc.send(DM, "alice", "not set up yet")
        #expect(DMMessageCrypto.header(before.ciphertext)?.setUp == false)
        #expect(await mac.read(before, "bob") == "not set up yet")
        // Once he has, his message says that, and Alice's Mac keeps it: a server that later says he
        // isn't set up and hands out another key gets a warning, not a silent swap.
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        await server.settle()
        let setUpNow = try await pc.send(DM, "alice", "set up now")
        #expect(await mac.read(setUpNow, "bob") == "set up now")
        let swapped = Keys.toWire(Rings.newStoredKey().publicKey)
        server.wrapAPI = { userId, honest in
            guard userId == "alice" else { return honest }
            return PatchedAPI(honest, getPublicKeys: { id in
                id == "bob" ? PublicKeyHistory(current: swapped, setUp: false, keys: [.init(publicKey: swapped)]) : try await honest.getPublicKeys(id)
            })
        }
        try await mac.signIn("alice")
        await #expect(throws: DMKeyError.sendHeld) { try await mac.send(DM, "bob", "to whom?") }
        #expect(await mac.account.notices["bob"]?.kind == .changed)
    }

    @Test("judges each version's writer by the keys it first saw for it, whatever a version before said")
    func judgesEachWriterByTheKeysItFirstSaw() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Laptop")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        _ = try await laptop.account.unlock(vaultKey: recovery)
        await server.settle()
        mac.goOffline()
        laptop.goOffline()
        // With the laptop's backup key, a first version gives the laptop a signing key of the
        // thief's; a second, signed with it as the laptop, hands every computer a new backup key.
        let held = try #require(await laptop.account.local)
        let backupKey = try Base64.decode(try #require(held.backupKey))
        let laptopId = held.deviceId
        let base = try #require(await laptop.account.ring)
        let thief = DeviceKeyPair.newSigningKey()
        var swapped = base
        swapped.devices = base.devices.map { d in
            guard d.id == laptopId else { return d }
            var theirs = d
            theirs.signingKey = thief.publicKey
            return theirs
        }
        let api = try #require(laptop.api)
        func write(_ ring: Ring, _ key: Data, _ signer: P256.Signing.PrivateKey?) async throws {
            let latest = try #require(try await api.getKeyBackup(version: nil))
            let version = latest.version + 1
            var deviceKeys: [String: String] = [:]
            for d in base.devices { deviceKeys[d.id] = try Rings.sealForDevice(key, deviceId: d.id, publicKey: d.publicKey, "alice", version) }
            let data = try Rings.sealRing(ring, key, version)
            let signature = try signer.map {
                try Versions.sign(VersionContent(userId: "alice", version: version, writer: laptopId, publicKey: latest.publicKey,
                                                 sealedKey: latest.sealedKey, deviceKeys: deviceKeys, data: data), $0)
            }
            server.inject("alice", FakeServer.Version(publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys: deviceKeys, data: data,
                                                      writer: signer != nil ? laptopId : nil, signature: signature),
                          Versions.writeFields(key, replacing: nil, "alice").writeVerifier)
            await server.settle()
        }
        try await write(swapped, backupKey, nil)
        try await write(swapped, Bytes.random(32), try thief.signing)
        // The Mac judges the second by the laptop's signing key as it first saw it: not trusted.
        try await mac.signIn("alice")
        #expect(await mac.account.mode == .ready)
        #expect(await mac.account.local?.backupKey == Base64.encode(backupKey))
        #expect(await mac.account.alert == .tampered)
    }

    @Test("counts for someone only keys this computer took for them itself: ones another computer adds open nothing as theirs, and a removal drops them")
    func countsOnlyKeysItTookItself() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Laptop")
        let pc = Computer(server, "Bob's PC")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        _ = try await laptop.account.unlock(vaultKey: recovery)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await mac.send(DM, "bob", "hi")
        await server.settle()
        // Before it is removed, the laptop keeps two keys of the thief's as Bob's, with the key accepted
        // for him unchanged (so no notice): one among the keys seen for him, one among those that
        // opened his messages.
        let seenKey = Rings.newStoredKey()
        let openedKey = Rings.newStoredKey()
        let seenId = try Keys.keyId(seenKey.publicKey)
        let base = try #require(await laptop.account.ring)
        let bob = try #require(base.contacts["bob"])
        let backupKey = try Base64.decode(try #require(await laptop.account.local?.backupKey))
        let latest = try #require(try await laptop.api.getKeyBackup(version: nil))
        let version = latest.version + 1
        var planted = base
        var plantedBob = bob
        plantedBob.seen = (bob.seen ?? []) + [seenId]
        plantedBob.opened = (bob.opened ?? []) + [Keys.toWire(openedKey.publicKey)]
        plantedBob.seenAt = JS.isoString()
        planted.contacts["bob"] = plantedBob
        var deviceKeys: [String: String] = [:]
        for d in base.devices { deviceKeys[d.id] = try Rings.sealForDevice(backupKey, deviceId: d.id, publicKey: d.publicKey, "alice", version) }
        server.inject("alice", FakeServer.Version(publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys: deviceKeys,
                                                  data: try Rings.sealRing(planted, backupKey, version), writer: nil, signature: nil),
                      Versions.writeFields(backupKey, replacing: nil, "alice").writeVerifier)
        await server.settle()
        // A server that lists the first among Bob's keys, and delivers what the thief seals as his.
        server.user("bob").history[Keys.toWire(seenKey.publicKey)] = FakeServer.Seen(firstSeen: "", lastSeen: "9")
        func forge(_ key: StoredKey, _ text: String) throws -> DirectMessage {
            let alice = try #require(server.user("alice").current)
            let pair = try DMMessageCrypto.deriveKey(try Keys.importPrivate(key.privateKey), try Keys.importPublic(try #require(Keys.parseWire(alice))),
                                                     dmChannelId: DM)
            let id = DMMessageCrypto.newMessageId()
            let header = MessageHeader(id: id, from: try Keys.keyId(key.publicKey), to: try keyId_(alice), setUp: true)
            return try server.sendDm("bob", DM, try DMMessageCrypto.encryptV2(text, pair, MessageContext(dmChannelId: DM, senderId: "bob"), header),
                                     1, id: id)
        }
        let forged = [try forge(seenKey, "from the thief, as Bob"), try forge(openedKey, "the thief again")]
        await mac.account.clearCaches()
        for message in forged { #expect(await mac.read(message, "bob").hasPrefix("[encrypted message")) }
        let real = try await pc.send(DM, "alice", "the real Bob")
        #expect(await mac.read(real, "bob") == "the real Bob")
        // Removing the laptop writes Bob's keys as the Mac counts them: a computer that joins after
        // doesn't take the thief's either.
        _ = await mac.account.prepareKeyChange()
        let fresh = try #require(await mac.account.preparedVaultKey)
        let laptopId = try #require(await laptop.account.local).deviceId
        _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice"))
        await server.settle()
        let newest = try #require(server.user("alice").backups.last)
        let macKey = try Base64.decode(try #require(await mac.account.local?.backupKey))
        let ring = try Rings.openRing(newest.data, macKey, "alice", newest.version, try keyId_(newest.publicKey))
        let written = try #require(ring.contacts["bob"])
        #expect(!(written.seen ?? []).contains(seenId))
        #expect(!(written.opened ?? []).contains(Keys.toWire(openedKey.publicKey)))
        let win = Computer(server, "Windows")
        try await win.signIn("alice")
        #expect(try await win.account.unlock(vaultKey: fresh) == .ok)
        for message in forged { #expect(await win.read(message, "bob").hasPrefix("[encrypted message")) }
        #expect(await win.read(real, "bob") == "the real Bob")
    }

    @Test("keeps a removed computer out for good: a version that lists it again or drops the removal raises the alert, and the next write puts the removal back")
    func keepsARemovedComputerOutForGood() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let old = Computer(server, "Old laptop")
        let laptop = Computer(server, "Laptop")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        for c in [old, laptop] {
            try await c.signIn("alice")
            _ = try await c.account.unlock(vaultKey: recovery)
        }
        await server.settle()
        let oldEntry = try #require(await mac.account.ring?.devices.first { $0.name == "Old laptop" })
        _ = try await mac.account.removeDevice(oldEntry.id, grant: server.approve("alice"))
        await server.settle()
        await mac.account.dismissAlert()
        // A version, with the backup key the laptop holds, lists the old laptop again and no removals.
        try await laptop.signIn("alice")
        let backupKey = try Base64.decode(try #require(await laptop.account.local?.backupKey))
        let latest = try #require(try await laptop.api.getKeyBackup(version: nil))
        let version = latest.version + 1
        let laptopRing = try #require(await laptop.account.ring)
        var ring = laptopRing
        ring.devices = laptopRing.devices + [oldEntry]
        ring.removedDevices = []
        var deviceKeys: [String: String] = [:]
        for d in laptopRing.devices { deviceKeys[d.id] = try Rings.sealForDevice(backupKey, deviceId: d.id, publicKey: d.publicKey, "alice", version) }
        server.inject("alice", FakeServer.Version(publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys: deviceKeys,
                                                  data: try Rings.sealRing(ring, backupKey, version), writer: nil, signature: nil),
                      Versions.writeFields(backupKey, replacing: nil, "alice").writeVerifier)
        await server.settle()
        #expect(await mac.account.alert == .tampered)
        #expect(await mac.account.ring?.removedDevices.contains(oldEntry.id) == true)
        #expect(await mac.account.ring?.devices.map(\.id).contains(oldEntry.id) == false)
        // The Mac's next version carries the removal again, and the old laptop gets nothing.
        try await rewrite(mac)
        let newest = try #require(server.user("alice").backups.last)
        let macKey = try Base64.decode(try #require(await mac.account.local?.backupKey))
        let written = try Rings.openRing(newest.data, macKey, "alice", newest.version, try keyId_(newest.publicKey))
        #expect(written.removedDevices.contains(oldEntry.id))
        #expect(!written.devices.map(\.id).contains(oldEntry.id))
        #expect(!newest.deviceKeys.keys.contains(oldEntry.id))
    }

    @Test("takes in, when a computer already in the account unlocks again, only computers that wrote themselves in: the one that started over and one that joined it")
    func takesInOnlyComputersThatWroteThemselvesIn() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Laptop")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        _ = try await laptop.account.unlock(vaultKey: recovery)
        await server.settle()
        // The laptop's data is cleared and Alice, without her recovery key, starts over on it; then a
        // new PC joins with the new recovery key. The Mac can't check the start over (a computer it
        // never took in signed it): it keeps its keys and says so.
        laptop.clearData()
        try await laptop.signIn("alice")
        _ = await laptop.account.prepareKeyChange()
        let fresh = try #require(await laptop.account.preparedVaultKey)
        _ = try await laptop.account.startOver(grant: server.approve("alice"))
        let pc = Computer(server, "New PC")
        try await pc.signIn("alice")
        #expect(try await pc.account.unlock(vaultKey: fresh) == .ok)
        await server.settle()
        try await mac.signIn("alice")
        #expect(await mac.account.mode == .ready)
        #expect(await mac.account.alert == .untrustedBackup)
        // The Mac, which knows the account's computers from before, unlocks with the new key: the
        // newest version it opens is the PC's, but the laptop wrote itself in, in a version the
        // server keeps, so both come in, and the Mac writes itself in for both.
        #expect(try await mac.account.unlock(vaultKey: fresh) == .ok)
        await server.settle()
        #expect(await mac.account.devices().map(\.device.name).sorted() == ["Laptop", "Mac", "New PC"])
        let ids = [try #require(await laptop.account.local).deviceId, try #require(await mac.account.local).deviceId,
                   try #require(await pc.account.local).deviceId]
        #expect(try #require(server.user("alice").backups.last).deviceKeys.keys.sorted() == ids.sorted())
    }

    @Test("doesn't write back and forth while two computers keep different keys for someone")
    func doesntWriteBackAndForth() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Laptop")
        let pc = Computer(server, "Bob's PC")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        _ = try await laptop.account.unlock(vaultKey: recovery)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await mac.send(DM, "bob", "hi")
        await server.settle()
        pc.clearData()
        try await pc.signIn("bob")
        _ = try await pc.account.startOver(grant: server.approve("bob"))
        await server.settle()
        // Alice accepts Bob's new key on her laptop; her Mac still waits for her.
        #expect(try await laptop.account.acknowledge("bob") == true)
        await server.settle()
        let written = { server.user("alice").backups.last?.version ?? 0 }
        let before = written()
        // Each starts again, as on a reconnect: neither writes its own view of Bob over the other's.
        try await mac.signIn("alice")
        await server.settle()
        try await laptop.signIn("alice")
        await server.settle()
        #expect(written() - before <= 1)
        // Each still goes by its own: the Mac holds what it sends Bob until Alice accepts there.
        await #expect(throws: DMKeyError.sendHeld) { try await mac.send(DM, "bob", "still waiting") }
        #expect(await mac.account.notices["bob"]?.kind == .changed)
        let accepted = try await laptop.send(DM, "bob", "accepted here")
        #expect(await pc.read(accepted, "alice") == "accepted here")
    }

    @Test("leaves out, on a new computer's first look, a computer the version it opens doesn't seal the backup key for")
    func leavesOutAComputerTheVersionDoesntSeal() async throws {
        let server = setting()
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Laptop")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        _ = try await laptop.account.unlock(vaultKey: recovery)
        await server.settle()
        // A version that lists a computer of someone else's making, signed by itself, which the
        // backup key isn't sealed for (the server seals it only for a computer writing itself in).
        let keys = (id: Base64.url(Bytes.random(12)), publicKey: DeviceKeyPair.newDeviceKey().publicKey,
                    signingKey: DeviceKeyPair.newSigningKey().publicKey)
        let signing = DeviceKeyPair.newSigningKey()
        let plantedKeys = (id: keys.id, publicKey: keys.publicKey, signingKey: signing.publicKey)
        let planted = RingDevice(
            id: plantedKeys.id, name: "Mac", platform: "macOS", fingerprint: nil, publicKey: plantedKeys.publicKey, signingKey: plantedKeys.signingKey,
            addedAt: JS.isoString(),
            proof: try Signing.sign(try signing.signing, Rings.deviceStatement("alice", id: plantedKeys.id, publicKey: plantedKeys.publicKey,
                                                                              signingKey: plantedKeys.signingKey)))
        let backupKey = try Base64.decode(try #require(await laptop.account.local?.backupKey))
        let latest = try #require(try await laptop.api.getKeyBackup(version: nil))
        let laptopRing = try #require(await laptop.account.ring)
        var ring = laptopRing
        ring.devices = laptopRing.devices + [planted]
        let version = latest.version + 1
        var deviceKeys: [String: String] = [:]
        for d in laptopRing.devices { deviceKeys[d.id] = try Rings.sealForDevice(backupKey, deviceId: d.id, publicKey: d.publicKey, "alice", version) }
        server.inject("alice", FakeServer.Version(publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys: deviceKeys,
                                                  data: try Rings.sealRing(ring, backupKey, version), writer: nil, signature: nil),
                      Versions.writeFields(backupKey, replacing: nil, "alice").writeVerifier)
        await server.settle()
        let win = Computer(server, "Windows")
        try await win.signIn("alice")
        #expect(try await win.account.unlock(vaultKey: recovery) == .ok)
        await server.settle()
        #expect(await win.account.devices().map(\.device.name).sorted() == ["Laptop", "Mac", "Windows"])
        #expect(await win.account.alert == .tampered)
        #expect(await win.account.joined == [])
        let newest = try #require(server.user("alice").backups.last)
        #expect(!newest.deviceKeys.keys.contains(planted.id))
    }
}
