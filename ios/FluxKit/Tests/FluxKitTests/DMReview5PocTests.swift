import CryptoKit
import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

// src/lib/dm-keys/__tests__/review5-poc.test.ts, test for test, against the desktop's fakes ported
// (DMFakes/).
//
// Fifth review of the DM keys (2026-12-07, 723d472). Each test states what the design promises
// (docs/E2EE.md) and FAILS while the problem is there; the failure message shows what leaked or
// what was lost. Nothing here changes the implementation.

private let DM = "dm-ab"

/// What the desktop's tests read as `e.message`.
private func messageOf(_ error: Error) -> String {
    (error as? LocalizedError)?.errorDescription ?? String(describing: error)
}

/// `run().then(() => done, (e) => e.message)`.
private func outcome(_ done: String, _ run: () async throws -> Void) async -> String {
    do {
        try await run()
        return done
    } catch {
        return messageOf(error)
    }
}

/// `r.ok ? "ok" : r.reason`.
private func reasonOf(_ result: UnlockResult) -> String {
    switch result {
    case .ok, .rotated: "ok"
    case .failed(let reason, _): reason.rawValue
    }
}

/// `c.account.unlock(vaultKey).then((r) => (r.ok ? "ok" : r.reason), (e) => e.message)`.
private func unlockOutcome(_ c: Computer, _ vaultKey: String) async -> String {
    do {
        return reasonOf(try await c.account.unlock(vaultKey: vaultKey))
    } catch {
        return messageOf(error)
    }
}

/// The ring's current key pair: what a computer of the account holds and sends with.
private func currentKey(_ ring: Ring) throws -> StoredKey {
    for k in ring.keys where try Keys.keyId(k.publicKey) == ring.current { return k }
    throw FakeError("the ring has no current key")
}

/// What the holder of `key` (one of Alice's keys) reads of Alice's v2 `message` to Bob.
private func readWith(_ server: FakeServer, _ key: StoredKey, _ message: DirectMessage) throws -> String? {
    let wire = try #require(server.user("bob").current)
    let bob = try #require(Keys.parseWire(wire))
    let pair = try DMMessageCrypto.deriveKey(try Keys.importPrivate(key.privateKey), try Keys.importPublic(bob), dmChannelId: message.dmChannelId)
    return try? DMMessageCrypto.decryptV2(message.ciphertext, pair, MessageContext(dmChannelId: message.dmChannelId, senderId: message.senderId))
}

/// A server that answers `getPublicKeys` as `lie` says (given the asker, the person asked about and
/// the honest answer) and every other route honestly.
private func lyingAboutKeys(_ server: FakeServer,
                            _ lie: @escaping @Sendable (_ asker: String, _ id: String, _ real: PublicKeyHistory) -> PublicKeyHistory) {
    server.wrapAPI = { userId, honest in
        PatchedAPI(honest, getPublicKeys: { id in
            let real = try await honest.getPublicKeys(id)
            return id == userId ? real : lie(userId, id, real)
        })
    }
}

/// `{ ...real, setUp: false }`.
private func notSetUp(_ real: PublicKeyHistory) -> PublicKeyHistory {
    var lied = real
    lied.setUp = false
    return lied
}

/// `{ current: swapped, setUp: false, keys: [{ publicKey: swapped }, ...real.keys] }`.
private func swappedIn(_ swapped: String, _ real: PublicKeyHistory) -> PublicKeyHistory {
    PublicKeyHistory(current: swapped, setUp: false, keys: [PublicKeyHistory.Entry(publicKey: swapped)] + real.keys)
}

/// The nightly backup of flux.db these tests take of Alice's rows:
/// `{ backups: [...alice.backups], current: alice.current, history: new Map(alice.history), verifiers: new Map(alice.verifiers) }`.
private struct Snapshot {
    let backups: [KeyBackup]
    let current: String?
    let history: [String: FakeServer.Seen]
    let verifiers: [Int: String]

    init(_ u: FakeServer.User) {
        backups = u.backups
        current = u.current
        history = u.history
        verifiers = u.verifiers
    }

    /// Object.assign(alice, snapshot).
    func assign(to u: FakeServer.User) {
        u.backups = backups
        u.current = current
        u.history = history
        u.verifiers = verifiers
    }
}

@Suite("review 5 PoCs", .serialized) struct DMReview5PocTests {
    /// One ordinary version the stolen laptop writes through its own session, by every rule the honest
    /// server holds it to (keys.rs put_backup): the same account key and backup key, the backup key
    /// sealed for every computer the latest version seals it for, signed by the laptop, showing the
    /// write key. Only the sealed ring, which the server can't read, is the thief's: `ring`.
    /// (This file's own, as in review5-poc.test.ts: it seals for every computer of the laptop's ring,
    /// and throws when the server refuses it.)
    private func ordinaryWrite(_ laptop: Computer, _ ring: Ring) async throws {
        let api: any DMKeysAPI = laptop.api
        let local = try #require(await laptop.account.local)
        let held = try #require(local.backupKey)
        let backupKey = try Base64.decode(held)
        let latest = try #require(try await api.getKeyBackup(version: nil))
        let version = latest.version + 1
        var deviceKeys: [String: String] = [:]
        for d in try #require(await laptop.account.ring).devices {
            deviceKeys[d.id] = try Rings.sealForDevice(backupKey, deviceId: d.id, publicKey: d.publicKey, "alice", version)
        }
        let data = try Rings.sealRing(ring, backupKey, version)
        let signature = try Versions.sign(VersionContent(userId: "alice", version: version, writer: local.deviceId, publicKey: latest.publicKey,
                                                         sealedKey: latest.sealedKey, deviceKeys: deviceKeys, data: data),
                                          try local.signingKey.signing)
        let fields = Versions.writeFields(backupKey, replacing: backupKey, "alice")
        _ = try await api.putKeyBackup(KeyBackupWrite(expectedVersion: latest.version, publicKey: latest.publicKey, sealedKey: latest.sealedKey,
                                                      deviceKeys: deviceKeys, data: data, pastPublicKeys: [], writer: local.deviceId,
                                                      signature: signature, writeVerifier: fields.writeVerifier, writeProof: fields.writeProof),
                                       grant: nil)
        await laptop.server.settle()
    }

    @Test("R5-1. one ordinary write from a laptop about to be removed lists Alice's PC as removed: her Mac drops the PC for good, can no longer write, and removing the laptop locks the PC out")
    func r5_1() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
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
        await mac.account.dismissJoined()
        let pcId = try #require(await pc.account.local).deviceId
        #expect(await mac.account.devices().map(\.device.name).sorted() == ["Mac", "PC", "Stolen laptop"])

        // The laptop is stolen. The thief writes one ordinary version, which the honest server takes
        // (it is sealed for the PC as before; the server can't read the ring). Its ring says the PC was
        // removed. No removal happened: a removal comes only with an approved key change.
        var ring = try #require(await laptop.account.ring)
        ring.devices = ring.devices.filter { $0.id != pcId }
        ring.removedDevices = ring.removedDevices + [pcId]
        try await ordinaryWrite(laptop, ring)
        try await mac.signIn("alice")

        let macAlert = await mac.account.alert
        let computers = await mac.account.devices().map(\.device.name).sorted()
        // An ordinary write of the Mac's (Settings > Privacy > Make a new one).
        let newRecoveryKey = await outcome("made") { try await rewrite(mac) }
        // Alice removes the stolen laptop, as she should: a fresh approval, a new recovery key.
        _ = await mac.account.prepareKeyChange()
        let newRecovery = try #require(await mac.account.preparedVaultKey)
        let laptopId = try #require(await laptop.account.local).deviceId
        let removal = await outcome("removed") { _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice")) }
        await server.settle()
        try await pc.signIn("alice")
        let pcAfterRemoval = await pc.account.mode
        // On the PC, she enters the new recovery key, as the locked PC asks.
        var pcUnlock = "not asked"
        if pcAfterRemoval == .locked { pcUnlock = await unlockOutcome(pc, newRecovery) }

        // { alert: macSees.alert, ... }: whatever the Mac's alert says.
        _ = macAlert
        #expect(computers == ["Mac", "PC", "Stolen laptop"])
        #expect(newRecoveryKey == "made")
        #expect(removal == "removed")
        #expect(pcAfterRemoval == .ready)
        #expect(pcUnlock == "not asked")
    }

    @Test("R5-3. after flux.db is restored from before a removal, a computer that missed the removal stays 'behind' once the Mac put its version back: it seals with the removed laptop's key, and its Put mine back makes that key the account's again")
    func r5_3() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "PC")
        let laptop = Computer(server, "Stolen laptop")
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
        try await bobPc.send(DM, "alice", "hi back")
        await server.settle()
        // The nightly backup of flux.db is taken here.
        let alice = server.user("alice")
        let snapshot = Snapshot(alice)

        // During the day the PC meets two people (each kept in a new version), then sleeps.
        for name in ["carol", "dave"] {
            server.dm("dm-a-\(name)", "alice", name)
            try await Computer(server, name).signIn(name)
            _ = try await pc.account.safetyCodeFor(name)
            await server.settle()
        }
        pc.goOffline()
        // The laptop is stolen; it holds the account key of now.
        let old = try currentKey(try #require(await laptop.account.ring))
        // Alice removes it from her Mac. Bob accepts her new key.
        _ = try await mac.account.removeDevice(try #require(await laptop.account.local).deviceId, grant: server.approve("alice"))
        await server.settle()
        #expect(try await bobPc.account.acknowledge("alice") == true)

        // The disk dies and last night's flux.db is restored. The Mac puts its version back, as its
        // alert asks (it removes the laptop again, with a fresh approval).
        snapshot.assign(to: alice)
        alice.removedDevices = []
        try await mac.signIn("alice")
        try await mac.account.restoreServer(grant: server.approve("alice"))
        await server.settle()
        #expect(await mac.account.alert == nil)
        // Bob writes to Alice's new key; her Mac reads it.
        let afterRemoval = try await bobPc.send(DM, "alice", "sent after the removal")
        #expect(await mac.read(afterRemoval, "bob") == "sent after the removal")

        // The PC wakes up. The server's copy is now the Mac's, newer than anything the PC has seen,
        // but its number is lower than the PC's last version.
        try await pc.signIn("alice")
        let pcAlert = await pc.account.alert
        let sent = try? await pc.send(DM, "bob", "the door code is 4471")
        let stolenRead = try sent.flatMap { try readWith(server, old, $0) }
        // Its alert offers Put mine back, which asks for an approval to start over to the PC's key.
        let offer = try await pc.account.restoreChange()
        let putBack = await outcome("put back") { try await pc.account.restoreServer(grant: server.approve("alice")) }
        await server.settle()
        try await mac.signIn("alice")
        let backups = server.user("alice").backups
        let newest = try #require(backups.last)
        let laptopHeld = try #require(await laptop.account.local?.backupKey)
        let laptopBackupKey = try Base64.decode(laptopHeld)
        let newestJwk = try #require(Keys.parseWire(newest.publicKey))
        let newestKeyId = try Keys.keyId(newestJwk)
        let laptopOpensBackup = (try? Rings.openRing(newest.data, laptopBackupKey, "alice", newest.version, newestKeyId)) != nil
        // What the Mac read before, and what Bob sends now.
        let macRereads = await mac.read(afterRemoval, "bob")
        let macSeesBob = await mac.read(try await bobPc.send(DM, "alice", "all good here"), "bob")

        // { pcAlert, putBack }: whatever they are.
        _ = (pcAlert, putBack)
        #expect(stolenRead == nil)
        let oldId = try Keys.keyId(old.publicKey)
        #expect((offer?.keyId == oldId) == false)
        #expect(laptopOpensBackup == false)
        #expect(macRereads == "sent after the removal")
        #expect(macSeesBob == "all good here")
    }

    @Test("R5-4. after flux.db is restored from before Alice made a new recovery key, Put mine back is refused, and her computers can't write: not even to remove a stolen laptop")
    func r5_4() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Laptop")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        _ = try await laptop.account.unlock(vaultKey: recovery)
        try await mac.signIn("alice")
        // The nightly backup of flux.db is taken here.
        let alice = server.user("alice")
        let snapshot = Snapshot(alice)
        // Alice makes a new recovery key (Settings, Privacy): a new backup key, the same account key.
        try await rewrite(mac)
        await server.settle()

        // The disk dies and last night's flux.db is restored.
        snapshot.assign(to: alice)
        try await mac.signIn("alice")
        let alert = await mac.account.alert
        // Put mine back, as the alert offers (no approval: the account key is the same).
        let offer = try await mac.account.restoreChange()
        let putBack = await outcome("put back") { try await mac.account.restoreServer(grant: offer != nil ? server.approve("alice") : nil) }
        // Then the laptop is stolen, and she removes it.
        let laptopId = try #require(await laptop.account.local).deviceId
        let removal = await outcome("removed") { _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice")) }
        #expect(alert == .serverBehind)
        #expect(putBack == "put back")
        #expect(removal == "removed")
    }

    @Test("R5-5. after flux.db is restored from before Alice set up, her set-up computers say nothing, offer no way back, and can't write: not even to remove a stolen laptop")
    func r5_5() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Laptop")
        try await mac.signIn("alice")
        // The nightly backup of flux.db is taken here, the night before Alice set up.
        let alice = server.user("alice")
        let snapshot = Snapshot(alice)
        let recovery = newVaultKey()
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        _ = try await laptop.account.unlock(vaultKey: recovery)
        try await mac.signIn("alice")

        // The disk dies and last night's flux.db is restored.
        snapshot.assign(to: alice)
        try await mac.signIn("alice")
        let mode = await mac.account.mode
        let alert = await mac.account.alert
        let offer = try? await mac.account.restoreChange()
        let putBack = await outcome("put back") { try await mac.account.restoreServer(grant: offer != nil ? server.approve("alice") : nil) }
        let laptopId = try #require(await laptop.account.local).deviceId
        let removal = await outcome("removed") { _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice")) }
        #expect(mode == .ready)
        #expect(alert == .serverBehind)
        #expect(putBack == "put back")
        #expect(removal == "removed")
    }

    @Test("R5-6. a server that tells each of two set-up people the other never set up keeps both on v1, so no message says either set up: it swaps Bob's key with no warning, and Alice's next message is sealed to its key (R4-6 again)")
    func r5_6() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let swapped = Locked<String?>(nil)
        // To each of them, the other isn't set up; to Alice, once it chooses, Bob's key is the server's.
        lyingAboutKeys(server) { asker, id, real in
            if asker == "alice", id == "bob", let s = swapped.read({ $0 }), !s.isEmpty { return swappedIn(s, real) }
            return notSetUp(real)
        }
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        // They talk, and each app reads what the other sends, as the app does as messages arrive.
        #expect(await pc.read(try await mac.send(DM, "bob", "hi"), "alice") == "hi")
        #expect(await mac.read(try await pc.send(DM, "alice", "hi back"), "bob") == "hi back")
        await server.settle()

        // Weeks later the server hands Alice its own key as Bob's.
        let evil = Rings.newStoredKey()
        swapped.write { $0 = Keys.toWire(evil.publicKey) }
        await mac.account.theirKeyChanged("bob")
        let sent = try? await mac.send(DM, "bob", "the door code is 4471")
        let header = sent.flatMap { DMMessageCrypto.header($0.ciphertext) }
        let evilId = try Keys.keyId(evil.publicKey)
        let sealedToServer = header?.to == evilId || (sent != nil && header == nil)
        #expect(await mac.account.notices["bob"] != nil)
        #expect(sealedToServer == false)
    }

    @Test("R5-7. a server that swaps Bob's key just after he sets up, before Alice reads a message of his saying so, gets its own key pinned as his set-up key by that very message: she goes on sealing to it, unwarned")
    func r5_7() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let swapped = Locked<String?>(nil)
        // To Alice only: Bob isn't set up and, once it chooses, his key is the server's. Bob hears the truth.
        lyingAboutKeys(server) { asker, id, real in
            if asker != "alice" || id != "bob" { return real }
            if let s = swapped.read({ $0 }), !s.isEmpty { return swappedIn(s, real) }
            return notSetUp(real)
        }
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await pc.signIn("bob")
        // They meet before Bob sets up, and talk.
        #expect(await pc.read(try await mac.send(DM, "bob", "hi"), "alice") == "hi")
        #expect(await mac.read(try await pc.send(DM, "alice", "hi back"), "bob") == "hi back")

        // Bob sets up. Before he writes again, the server hands Alice its own key as his.
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        await server.settle()
        let evil = Rings.newStoredKey()
        swapped.write { $0 = Keys.toWire(evil.publicKey) }
        await mac.account.theirKeyChanged("bob")
        // Bob's next message says he set up, sealed with his own key; Alice's app reads it as it arrives.
        let fromBob = try await pc.send(DM, "alice", "I saved my recovery key")
        #expect(DMMessageCrypto.header(fromBob.ciphertext)?.setUp == true)
        #expect(await mac.read(fromBob, "bob") == "I saved my recovery key")

        let sent = try? await mac.send(DM, "bob", "the door code is 4471")
        let header = sent.flatMap { DMMessageCrypto.header($0.ciphertext) }
        let evilId = try Keys.keyId(evil.publicKey)
        let sealedToServer = header?.to == evilId || (sent != nil && header == nil)
        #expect(await mac.account.notices["bob"] != nil)
        #expect(sealedToServer == false)
    }

    @Test("R5-8. after Alice removes a lost laptop, everything her 0.6 contact sends until his app restarts is hidden on her computers for good: 0.6 keeps the key it fetched, and her apps hide messages to a replaced key")
    func r5_8() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Lost laptop")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        _ = try await laptop.account.unlock(vaultKey: recovery)
        try await mac.signIn("alice")
        // Bob hasn't updated yet: his 0.6.1 app, started this morning.
        let bob = App06(server, MemoryDMKeyStore(), "bob")
        try await bob.start()
        #expect(await mac.read(try await bob.send(DM, "alice", "lunch at noon?"), "bob") == "lunch at noon?")

        // Alice loses her laptop and removes it, as she should.
        _ = try await mac.account.removeDevice(try #require(await laptop.account.local).deviceId, grant: server.approve("alice"))
        await server.settle()
        // Bob's app is still running, as desktop apps are for days.
        let later = try await bob.send(DM, "alice", "running 10 minutes late")
        let macSees = await mac.read(later, "bob")
        #expect(macSees == "running 10 minutes late")
    }

    @Test("R5-9. an old computer unlocking with the recovery key of a start over loses its old keys for good if its one write fails: the joined version was already saved over its own")
    func r5_9() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        // The network drops while `failWrite` is set: a write of Alice's fails as fetch does.
        let failWrite = Locked(false)
        server.wrapAPI = { userId, honest in
            guard userId == "alice" else { return honest }
            return PatchedAPI(honest, putKeyBackup: { write, grant in
                var fail = false
                failWrite.write { set in
                    fail = set
                    set = false
                }
                if !fail { return try await honest.putKeyBackup(write, grant: grant) }
                throw FakeError("Failed to fetch")
            })
        }
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Laptop")
        let bobPc = Computer(server, "Bob's PC")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        _ = try await laptop.account.unlock(vaultKey: recovery)
        try await bobPc.signIn("bob")
        try await bobPc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let fromBefore = try await mac.send(DM, "bob", "the flat's wifi password is hunter2")
        await server.settle()

        // The Mac is lost. Away from home with no recovery key, Alice starts over on a new PC.
        let pc = Computer(server, "New PC")
        try await pc.signIn("alice")
        _ = await pc.account.prepareKeyChange()
        let fresh = try #require(await pc.account.preparedVaultKey)
        _ = try await pc.account.startOver(grant: server.approve("alice"))
        await server.settle()
        // Back home, the laptop signs in again: it kept its keys, and reads what the account wrote before.
        try await laptop.signIn("alice")
        #expect(await laptop.read(fromBefore, "bob") == "the flat's wifi password is hunter2")
        // Alice enters the new recovery key there, as its alert asks, and the Wi-Fi drops for a moment.
        failWrite.write { $0 = true }
        let unlock = await unlockOutcome(laptop, fresh)
        // The app reconnects (or restarts) and she tries again.
        try await laptop.signIn("alice")
        let again: String
        if await laptop.account.mode == .locked {
            again = reasonOf(try await laptop.account.unlock(vaultKey: fresh))
        } else {
            again = await laptop.account.mode.rawValue
        }
        await server.settle()
        // Its joining never reached the server: it is locked again, as a new computer is, and the
        // recovery key brings it in (review 6, R6-1c). Its old keys stay all along.
        let laptopReads = await laptop.read(fromBefore, "bob")
        #expect(unlock == "Failed to fetch")
        #expect(again == "ok")
        #expect(laptopReads == "the flat's wifi password is hunter2")
    }

    @Test("R5-10. a computer the thief links from the stolen laptop is announced only in memory: one restart of Alice's app and nothing ever says it joined, and it reads on after the laptop's removal")
    func r5_10() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Stolen laptop")
        // The thief's own machine, which it names as Alice's is.
        let thief = Computer(server, "Mac")
        let bobPc = Computer(server, "Bob's PC")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        _ = try await laptop.account.unlock(vaultKey: recovery)
        try await bobPc.signIn("bob")
        try await bobPc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await mac.signIn("alice")
        await mac.account.dismissJoined()
        // The thief signs in to Flux on its machine (approving the sign-in in the laptop's browser,
        // which is signed in to Athion), and links it from the laptop with the app's own Add a
        // computer, typing both codes: the honest server takes it, as it does any link.
        try await thief.signIn("alice")
        try await joinWithBackupKey(thief, laptop)
        await server.settle()
        let whileRunning = await mac.account.joined.map(\.name)
        // Alice's Mac restarts (an update, a reboot) before she opens a DM and sees the notice.
        try await mac.signIn("alice")
        let afterRestart = await mac.account.joined.map(\.name)
        // She learns the laptop was stolen and removes it.
        _ = try await mac.account.removeDevice(try #require(await laptop.account.local).deviceId, grant: server.approve("alice"))
        await server.settle()
        _ = try await bobPc.account.acknowledge("alice")
        let secret = try await bobPc.send(DM, "alice", "sent after the laptop was removed")
        try await thief.signIn("alice")
        // { thiefReads }: whatever the thief reads.
        _ = await thief.read(secret, "bob")
        #expect(whileRunning == ["Mac"])
        #expect(afterRestart == ["Mac"])
        #expect(await mac.account.devices().map(\.device.name) == ["Mac", "Mac"])
    }
}
