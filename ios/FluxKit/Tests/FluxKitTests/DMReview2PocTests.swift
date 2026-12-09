import CryptoKit
import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

// src/lib/dm-keys/__tests__/review2-poc.test.ts, test for test, against the desktop's fakes ported
// (DMFakes/).
//
// Second adversarial review of the DM keys (2026-12-06, b4b4177). Each test states what the design
// promises (docs/E2EE.md) and FAILS while the attack works; the failure message shows what leaked
// or what was lost. Nothing here changes the implementation.

private let DM = "dm-ab"

/// A server whose answers to one user the test can rewrite (a malicious or compromised server).
private struct Hostile {
    let server: FakeServer
    /// The server's own apiFor(), past the overrides: a session of its own on every call.
    let honest: @Sendable (String) -> FakeSession
    let overrides: RouteOverrides
}

private func hostileServer(_ a: String = "alice", _ b: String = "bob") -> Hostile {
    let server = FakeServer()
    server.dm(DM, a, b)
    let overrides = RouteOverrides()
    overrides.install(on: server)
    return Hostile(server: server, honest: { [server] in server.honestApiFor($0) }, overrides: overrides)
}

private func myKeys(_ keys: [StoredKey]) throws -> [MyKey] {
    try keys.map { MyKey(id: try Keys.keyId($0.publicKey), privateKey: try Keys.importPrivate($0.privateKey)) }
}

private func theirKeys(_ server: FakeServer, _ userId: String) throws -> [TheirKey] {
    var out: [TheirKey] = []
    for wire in server.user(userId).history.keys {
        if let jwk = Keys.parseWire(wire) { out.append(TheirKey(id: try Keys.keyId(jwk), publicKey: try Keys.importPublic(jwk))) }
    }
    return out
}

/// `parseWireKey(wire)!`: the JWK, or a throw (as using the null would) for what isn't one.
private func jwkOf(_ wire: String?) throws -> JWK {
    guard let wire, let jwk = Keys.parseWire(wire) else { throw FakeError("not a key: \(wire ?? "null")") }
    return jwk
}

/// The conversation key the holder of `privateKey` shares with whoever has `wirePublic`.
private func conversationKey(_ privateKey: StoredKey, _ wirePublic: String) throws -> SymmetricKey {
    try DMMessageCrypto.deriveKey(try Keys.importPrivate(privateKey.privateKey), try Keys.importPublic(try jwkOf(wirePublic)), dmChannelId: DM)
}

private func readOrNull(_ ciphertext: String, _ key: SymmetricKey) -> String? {
    try? DMMessageCrypto.decrypt(ciphertext, key)
}

/// Whether any version on the server opens with `recovery` (what unlocking a new computer needs).
private func recoveryOpensAnything(_ server: FakeServer, _ userId: String, _ recovery: String) -> Bool {
    for b in server.user(userId).backups {
        do {
            let backupKey = try VaultSeal.open(b.sealedKey, recovery, userId)
            _ = try Rings.openRing(b.data, backupKey, userId, b.version, try Keys.keyId(try jwkOf(b.publicKey)))
            return true
        } catch {
            // Not this one.
        }
    }
    return false
}

/// `promise.then(() => ok, (e) => e.message)`.
private func outcome<T>(_ ok: String, _ run: () async throws -> T) async -> String {
    do {
        _ = try await run()
        return ok
    } catch {
        return error.localizedDescription
    }
}

/// `promise.then(() => null, (e) => e.status)`: the status it was refused with; nil once it went through.
private func refusedStatus<T>(_ run: () async throws -> T) async -> Int? {
    do {
        _ = try await run()
        return nil
    } catch {
        return statusOf(error)
    }
}

/// Milliseconds since `start`.
private func msSince(_ start: ContinuousClock.Instant) -> Int {
    let elapsed = ContinuousClock.now - start
    return Int((Double(elapsed.components.seconds) * 1000 + Double(elapsed.components.attoseconds) / 1e15).rounded())
}

/// `{ ...d, publicKey }` and the like: a copy of `value` changed by `change`.
private func with<T>(_ value: T, _ change: (inout T) -> Void) -> T {
    var copy = value
    change(&copy)
    return copy
}

@Suite("review 2 PoCs", .serialized) struct DMReview2PocTests {
    @Test("R2-1. nine junk versions from a stolen session end the recovery key, linking and new recovery keys, for good")
    func nineJunkVersionsFromAStolenSession() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let win = Computer(server, "Windows")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await win.signIn("alice")
        _ = try await win.account.unlock(vaultKey: recovery)
        await server.settle()
        #expect(recoveryOpensAnything(server, "alice", recovery) == true)

        // Overnight both computers are asleep. A stolen session token (no Athion approval) writes nine
        // versions that keep the account's key (so no approval is asked) and copy its sealed key (so
        // pruning, which keeps one version per sealed key, keeps none of the real ones).
        mac.goOffline()
        win.goOffline()
        let thief = server.apiFor("alice")
        var refused: [Int?] = []
        for _ in 0..<9 {
            let latest = try #require(try await thief.getKeyBackup(version: nil))
            refused.append(await refusedStatus {
                try await thief.putKeyBackup(KeyBackupWrite(expectedVersion: latest.version, publicKey: latest.publicKey, sealedKey: latest.sealedKey,
                                                            deviceKeys: [:], data: Base64.encode(Bytes.random(100)), pastPublicKeys: [],
                                                            writer: nil, signature: nil, writeVerifier: Base64.encode(Bytes.random(32))),
                                             grant: nil)
            })
        }
        // Only one of the account's computers, holding the backup key, writes now: all nine are refused.
        #expect(refused == Array(repeating: 403, count: 9))
        // In the morning both computers start, see a gap, keep their keys and write nothing (by design).
        try await mac.signIn("alice")
        try await win.signIn("alice")
        await server.settle()

        let fresh = Computer(server, "New laptop")
        try await fresh.signIn("alice")
        let unlock = try await fresh.account.unlock(vaultKey: recovery)
        let another = Computer(server, "Another laptop")
        try await another.signIn("alice")
        var linked: String
        do {
            let r = try await another.account.unlock(vaultKey: recovery)
            if case .failed(let reason, _) = r { linked = reason.rawValue } else { linked = "linked" }
        } catch {
            linked = error.localizedDescription
        }
        let newRecoveryKey = await outcome("replaced") { try await rewrite(mac) }
        #expect([await mac.account.mode, await win.account.mode] == [.ready, .ready])
        #expect(recoveryOpensAnything(server, "alice", recovery) == true)
        #expect(unlock == .ok)
        #expect(linked == "linked")
        #expect(newRecoveryKey == "replaced")
    }

    @Test("R2-2. a server that shows its own key as a set-up contact's for one fetch can forge their messages from then on, unwarned")
    func aServerThatShowsItsOwnKeyForOneFetch() async throws {
        let h = hostileServer()
        let (server, honest, overrides) = (h.server, h.honest, h.overrides)
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await mac.send(DM, "bob", "first sighting")
        await server.settle()
        #expect(try #require(await mac.account.ring?.contacts["bob"]).setUp == true)

        let serverKey = Rings.newStoredKey()
        let wire = Keys.toWire(serverKey.publicKey)
        // 1. One fetch (after a dm_key_changed the server sends whenever it likes) shows its key as Bob's current.
        overrides.set("alice") { session in
            PatchedAPI(session, getPublicKeys: { id in
                var real = try await honest("alice").getPublicKeys(id)
                guard id == "bob" else { return real }
                real.current = wire
                real.keys = [.init(publicKey: wire)] + real.keys
                return real
            })
        }
        await mac.account.theirKeyChanged("bob")
        let warnedWhileSwapped = await mac.account.notices["bob"] != nil
        // 2. The next fetch is Bob's real key again, with the server's key left among his older ones.
        overrides.set("alice") { session in
            PatchedAPI(session, getPublicKeys: { id in
                var real = try await honest("alice").getPublicKeys(id)
                guard id == "bob" else { return real }
                real.keys = real.keys + [.init(publicKey: wire)]
                return real
            })
        }
        await mac.account.theirKeyChanged("bob")
        await server.settle()
        // 3. A message "from Bob" that only the server's key opens.
        let forged = try server.sendDm("bob", DM, try DMMessageCrypto.encrypt("Bob here: new number, send the code to 555-0100",
                                                                               try conversationKey(serverKey, try jwkWire(server.user("alice").current))))
        let shown = await mac.read(forged, "bob")
        #expect(warnedWhileSwapped == true)
        #expect(shown == DMText.decryptionFailed)
        #expect(await mac.account.notices["bob"] != nil)
    }

    @Test("R2-3. an old signed version served under a newer number undoes a removal: the removed laptop reads what comes next")
    func anOldSignedVersionServedUnderANewerNumber() async throws {
        let h = hostileServer()
        let (server, honest, overrides) = (h.server, h.honest, h.overrides)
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
        try await mac.send(DM, "bob", "hi bob") // the Mac meets Bob and writes a version, signed by the Mac
        await server.settle()
        let winId = try #require(await win.account.local).deviceId
        let laptopId = try #require(await laptop.account.local).deviceId
        // An old version one of her computers signed, with a seal for Windows. (Which computer writes
        // the pin for Bob first is a race: all of hers hear that Bob set up.)
        let old = try #require(server.user("alice").backups.reversed().first { present($0.writer) && present($0.deviceKeys[winId]) })

        _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice"))
        await server.settle()
        _ = try await pc.account.acknowledge("alice")
        let removal = try #require(server.user("alice").backups.last).version
        #expect(await win.account.local?.version == removal)
        #expect(try #require(await win.account.ring).removedDevices.contains(laptopId))

        // The server answers that "version removal+1" is the Mac's old version (whose own number,
        // signature and seals still say version old.version), and that the latest is some junk.
        let junk = KeyBackup(version: removal + 2, publicKey: try #require(server.user("alice").current), sealedKey: Base64.encode(Bytes.random(60)),
                             deviceKeys: [:], data: Base64.encode(Bytes.random(100)), createdAt: JS.isoString(), writer: nil, signature: nil)
        overrides.set("alice") { session in
            PatchedAPI(session, getKeyBackup: { version in
                if version == nil || version == removal + 2 { return junk }
                if version == removal + 1 { return old }
                return try await honest("alice").getKeyBackup(version: version)
            })
        }
        try await win.signIn("alice") // Windows' next start
        let secret = try? await win.send(DM, "bob", "sent after the laptop was removed")
        var laptopRead: String?
        if let secret { laptopRead = await laptop.read(secret, "bob") }
        #expect(try #require(await win.account.ring).removedDevices.contains(laptopId) == true)
        #expect((await win.account.local?.backupKey == laptop.account.local?.backupKey) == false)
        // The latest the server shows seals the backup key for no computer, so the real server would
        // drop what Windows sends: it sends nothing, and the laptop has nothing to read (review 6, R6-2).
        #expect(laptopRead == nil)
    }

    @Test("R2-4. a stolen session sets up an account that hasn't yet: contacts switch to its key silently, the owner is locked out")
    func aStolenSessionSetsUpAnAccountThatHasntYet() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Alice's Mac")
        try await mac.signIn("alice") // updated, chose "Later": not set up yet
        let pc = Computer(server, "Bob's PC")
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await pc.send(DM, "alice", "hi alice") // Bob meets Alice (not set up)
        await server.settle()
        #expect(await mac.account.mode == .unset)

        // Alice's stolen session writes the first version: setting up needs a fresh approval now, which
        // a stolen session can't get, so the server refuses it.
        server.requireSetupApproval = true
        let thiefKey = Rings.newStoredKey()
        let thief = server.apiFor("alice")
        let refused = await refusedStatus {
            try await thief.putKeyBackup(KeyBackupWrite(expectedVersion: 0, publicKey: Keys.toWire(thiefKey.publicKey),
                                                        sealedKey: Base64.encode(Bytes.random(60)), deviceKeys: [:],
                                                        data: Base64.encode(Bytes.random(100)), pastPublicKeys: [], writer: nil, signature: nil,
                                                        writeVerifier: Base64.encode(Bytes.random(32))), grant: nil)
        }
        #expect(refused == 403)
        // A server in the thief's hands does it anyway: it says Alice is set up with the thief's key.
        let thiefWire = Keys.toWire(thiefKey.publicKey)
        server.user("alice").history[thiefWire] = FakeServer.Seen(firstSeen: "", lastSeen: "")
        server.user("alice").current = thiefWire
        server.user("alice").backups.append(KeyBackup(version: 1, publicKey: thiefWire, sealedKey: Base64.encode(Bytes.random(60)), deviceKeys: [:],
                                                      data: Base64.encode(Bytes.random(100)), createdAt: JS.isoString(), writer: nil, signature: nil))
        await pc.account.theirKeyChanged("alice")
        await server.settle()
        let secret = try? await pc.send(DM, "alice", "the door code is 4512")
        var thiefRead: String?
        if let secret { thiefRead = readOrNull(secret.ciphertext, try conversationKey(thiefKey, try jwkWire(server.user("bob").current))) }
        let aliceMode = await mac.account.mode
        #expect(aliceMode == .unset || aliceMode == .ready, "aliceMode: \(aliceMode)")
        #expect(await pc.account.notices["alice"] != nil)
        #expect(thiefRead == nil)
    }

    @Test("R2-5. a computer about to be removed swaps another computer's device key in the ring; the removal then hands it the new backup key")
    func aComputerAboutToBeRemovedSwapsAnotherComputersDeviceKey() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let win = Computer(server, "Windows")
        let laptop = Computer(server, "Stolen laptop")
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
        try await mac.send(DM, "bob", "hi")
        await server.settle()

        // Before Alice notices the laptop is gone, the thief writes one ordinary version with the backup
        // key the laptop holds: the same ring, but Windows' entry carries a device key of the thief's.
        let winId = try #require(await win.account.local).deviceId
        let laptopId = try #require(await laptop.account.local).deviceId
        let planted = DeviceKeyPair.newDeviceKey()
        let backupKey = try Base64.decode(try #require(await laptop.account.local?.backupKey))
        let latest = try #require(try await laptop.api.getKeyBackup(version: nil))
        let version = latest.version + 1
        let ring = with(try #require(await laptop.account.ring)) { ring in
            ring.devices = ring.devices.map { d in d.id == winId ? with(d) { $0.publicKey = planted.publicKey } : d }
        }
        var deviceKeys: [String: String] = [:]
        for d in ring.devices { deviceKeys[d.id] = try Rings.sealForDevice(backupKey, deviceId: d.id, publicKey: d.publicKey, "alice", version) }
        // The server takes it from the laptop (its own session, holding the backup key); put there
        // directly rather than rebuilt with the laptop's signature and write key.
        server.inject("alice", FakeServer.Version(publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys: deviceKeys,
                                                  data: try Rings.sealRing(ring, backupKey, version), writer: nil, signature: nil),
                      Versions.writeFields(backupKey, replacing: nil, "alice").writeVerifier)
        await server.settle()
        // Settings > Privacy shows the same three computers, same names: nothing to see.
        #expect((await mac.account.devices()).map(\.device.name).sorted() == ["Mac", "Stolen laptop", "Windows"])

        _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice"))
        await server.settle()
        _ = try await pc.account.acknowledge("alice")
        let secret = try await pc.send(DM, "alice", "sent after the laptop was removed")
        // A v2 message opens only as the message it is, read by Alice: the same opening reads it with
        // the Mac's own keys, so a null below means the thief's keys don't open it.
        let reading = Reading(messageId: secret.id, senderId: secret.senderId, me: "alice")
        let ownRead = Conversation(DM, mine: try myKeys(try #require(await mac.account.ring).keys), theirs: try theirKeys(server, "bob"))
            .open(secret.ciphertext, reading)

        // The thief opens the new backup key with the key it planted under Windows' id.
        let newest = try #require(server.user("alice").backups.last)
        var stolenRead: String?
        do {
            guard let sealed = newest.deviceKeys[winId] else { throw FakeError("not sealed for Windows") }
            let stolen = try Rings.openForDevice(sealed, try planted.agreement, "alice", winId, newest.version)
            let loot = try Rings.openRing(newest.data, stolen, "alice", newest.version, try Keys.keyId(try jwkOf(newest.publicKey)))
            stolenRead = Conversation(DM, mine: try myKeys(loot.keys), theirs: try theirKeys(server, "bob")).open(secret.ciphertext, reading)
        } catch {
            // The secure outcome: the removal's backup key reaches only the remaining computers.
        }
        #expect(ownRead == "sent after the laptop was removed")
        #expect(stolenRead == nil)
        #expect(await win.account.local?.backupKey != laptop.account.local?.backupKey)
    }

    @Test("R2-5b. the same kind of write plants a future-dated 'accepted' key for a contact: a server that hands it out then reads what is sent")
    func theSameKindOfWritePlantsAFutureDatedAcceptedKey() async throws {
        let h = hostileServer()
        let (server, honest, overrides) = (h.server, h.honest, h.overrides)
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Stolen laptop")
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

        let evil = Rings.newStoredKey()
        let evilWire = Keys.toWire(evil.publicKey)
        let evilId = try Keys.keyId(evil.publicKey)
        let backupKey = try Base64.decode(try #require(await laptop.account.local?.backupKey))
        let latest = try #require(try await laptop.api.getKeyBackup(version: nil))
        let version = latest.version + 1
        let base = try #require(await laptop.account.ring)
        let ring = with(base) { ring in
            // `{ ...base.contacts.bob, ... }`: Bob's entry as the laptop has it (none: nothing), these fields changed.
            var bob = base.contacts["bob"] ?? ContactKey(keyId: "", publicKey: "", setUp: false, seenAt: "")
            bob.keyId = evilId
            bob.publicKey = evilWire
            bob.setUp = true
            bob.seenAt = "2099-01-01T00:00:00.000Z"
            bob.seen = [evilId]
            ring.contacts["bob"] = bob
        }
        var deviceKeys: [String: String] = [:]
        for d in ring.devices { deviceKeys[d.id] = try Rings.sealForDevice(backupKey, deviceId: d.id, publicKey: d.publicKey, "alice", version) }
        // The server takes it from the laptop (its own session, holding the backup key); put there
        // directly rather than rebuilt with the laptop's signature and write key.
        server.inject("alice", FakeServer.Version(publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys: deviceKeys,
                                                  data: try Rings.sealRing(ring, backupKey, version), writer: nil, signature: nil),
                      Versions.writeFields(backupKey, replacing: nil, "alice").writeVerifier)
        await server.settle()
        // Later (even after the laptop is removed), the server hands out the planted key as Bob's.
        overrides.set("alice") { session in
            PatchedAPI(session, getPublicKeys: { id in
                var real = try await honest("alice").getPublicKeys(id)
                guard id == "bob" else { return real }
                real.current = evilWire
                real.keys = [.init(publicKey: evilWire)] + real.keys
                return real
            })
        }
        try await mac.signIn("alice")
        let secret = try? await mac.send(DM, "bob", "something private")
        var read: String?
        if let secret { read = readOrNull(secret.ciphertext, try conversationKey(evil, try jwkWire(server.user("alice").current))) }
        #expect(await mac.account.notices["bob"] != nil)
        #expect(read == nil)
    }

    @Test("R2-6. a contact's app that was offline during a removal keeps sealing to the removed computer's key after it reconnects")
    func aContactsAppOfflineDuringARemovalKeepsSealingToTheRemovedKey() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Alice's Mac")
        let bobPc = Computer(server, "Bob's PC")
        let bobLaptop = Computer(server, "Bob's stolen laptop")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let bobRecovery = newVaultKey()
        try await bobPc.signIn("bob")
        try await bobPc.account.setUp(vaultKey: bobRecovery, grant: nil)
        try await bobLaptop.signIn("bob")
        _ = try await bobLaptop.account.unlock(vaultKey: bobRecovery)
        try await mac.send(DM, "bob", "hello")
        await server.settle()

        // Alice's Mac sleeps (its gateway connection drops) while Bob removes his stolen laptop.
        mac.goOffline()
        _ = try await bobPc.account.removeDevice(try #require(await bobLaptop.account.local).deviceId, grant: server.approve("bob"))
        await server.settle()
        // The Mac wakes: the gateway reconnects and the store runs initialize() -> start() again.
        mac.goOnline()
        try await mac.account.start()
        await server.settle()
        let secret = try? await mac.send(DM, "bob", "sent after Bob removed his laptop")
        var laptopRead: String?
        if let secret { laptopRead = await bobLaptop.read(secret, "alice") }
        #expect(secret == nil)
        #expect((laptopRead == "sent after Bob removed his laptop" ? laptopRead : nil) == nil)
    }

    @Test("R2-9. after starting over elsewhere, an old computer keeps sending under the abandoned key, and contacts read it unwarned")
    func afterStartingOverElsewhereAnOldComputerKeepsSending() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Stolen laptop")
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
        // The laptop is stolen and the recovery key lost: Alice starts over on a new computer (with a
        // fresh Athion approval), which signs out every other session.
        let fresh = Computer(server, "New computer")
        try await fresh.signIn("alice")
        _ = try await fresh.account.startOver(grant: server.approve("alice"))
        await server.settle()
        _ = try await pc.account.acknowledge("alice")
        // She signs in on her Mac again. It can't check the new version, keeps its keys (by design)...
        try await mac.signIn("alice")
        #expect(await mac.account.mode == .ready)
        // ...and keeps sending with the key the account just abandoned, which the laptop holds.
        let secret = try? await mac.send(DM, "bob", "sent from the Mac after starting over")
        var bobReads: String?
        var laptopReads: String?
        if let secret {
            bobReads = await pc.read(secret, "alice")
            laptopReads = await laptop.read(secret, "bob")
        }
        #expect(secret == nil)
        #expect(await pc.account.notices["alice"] == nil)
        #expect(bobReads == nil)
        #expect(laptopReads == nil)
    }

    @Test("R2-7. 64 uploads by a contact who isn't set up (or their stolen session) make the whole conversation unreadable for the other side")
    func sixtyFourUploadsByAContactWhoIsntSetUp() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Alice's Mac")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let bob = App06(server, MemoryDMKeyStore(), "bob")
        try await bob.start()
        let mine = try await mac.send(DM, "bob", "what Alice wrote")
        let his = try await bob.send(DM, "alice", "what Bob wrote")
        #expect(await mac.read(mine, "bob") == "what Alice wrote")

        let thief = server.apiFor("bob")
        for _ in 0..<64 { try await thief.setPublicKey(Keys.toWire(Rings.newStoredKey().publicKey)) }
        await server.settle()
        await mac.account.clearCaches() // or the next start, or Retry
        #expect(await mac.read(mine, "bob") == "what Alice wrote")
        #expect(await mac.read(his, "bob") == "what Bob wrote")
    }

    @Test("R2-8. one dm_key_share from a contact costs this much work, and nothing limits how often it comes", .timeLimit(.minutes(2)))
    func oneKeyShareFromAContactCostsThisMuchWork() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "mallory")
        let mac = Computer(server, "Mac")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        // Mallory isn't set up and has 64 keys in her history (the most the app tries).
        let mallory = server.apiFor("mallory")
        for _ in 0..<64 { try await mallory.setPublicKey(Keys.toWire(Rings.newStoredKey().publicKey)) }
        try await mac.send(DM, "mallory", "hi")
        await server.settle()
        // Sixteen shares (what the server keeps), each just under 64 KB, that open with none of the keys.
        for _ in 0..<16 { try await mallory.shareKeys(DM, data: Base64.encode(Bytes.random(48 * 1024))) }
        let started = ContinuousClock.now
        _ = try await mac.account.receiveShares(DM, "mallory")
        let ms = msSince(started)
        print("R2-8: one receiveShares took \(ms) ms (16 shares x \((await mac.account.ring?.keys.count ?? 0) + 1) of Alice's keys x 65 of Mallory's)")
        #expect(ms < 50)
    }
}

/// `server.user(id).current!` as a wire key to derive with: a throw (as using the null would) when there is none.
private func jwkWire(_ wire: String?) throws -> String {
    guard let wire else { throw FakeError("no key") }
    return wire
}
