import CryptoKit
import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

// src/lib/dm-keys/__tests__/review-poc.test.ts, test for test, against the desktop's fakes ported
// (DMFakes/).
//
// Adversarial review of the DM keys (2026-12-06). Each test states the property the design
// promises and FAILS while the attack works; the failure message shows what leaked.

private let DM = "dm-ab"

/// A server whose answers to one user can be rewritten by the test (a malicious or compromised server).
private struct Hostile {
    let server: FakeServer
    /// The server's own apiFor(), past the overrides: a session of its own on every call.
    let honest: @Sendable (String) -> FakeSession
    let overrides: RouteOverrides
}

private func hostileServer(_ users: String...) -> Hostile {
    let server = FakeServer()
    server.dm(DM, users.first ?? "alice", users.count > 1 ? users[1] : "bob")
    let overrides = RouteOverrides()
    overrides.install(on: server)
    return Hostile(server: server, honest: { [server] in server.honestApiFor($0) }, overrides: overrides)
}

private func myKeys(_ keys: [StoredKey]) throws -> [MyKey] {
    try keys.map { MyKey(id: try Keys.keyId($0.publicKey), privateKey: try Keys.importPrivate($0.privateKey)) }
}

private func theirKeys(_ api: any DMKeysAPI, _ userId: String) async throws -> [TheirKey] {
    let keys = try await api.getPublicKeys(userId).keys
    var out: [TheirKey] = []
    for entry in keys {
        if let jwk = Keys.parseWire(entry.publicKey) { out.append(TheirKey(id: try Keys.keyId(jwk), publicKey: try Keys.importPublic(jwk))) }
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

/// Lets background backup writes (remember() and receiveShares() start them unawaited) finish.
private func quiesce(_ server: FakeServer) async {
    for _ in 0..<5 {
        try? await Task.sleep(for: .milliseconds(20))
        await server.settle()
    }
}

/// `promise.then(() => null, (e) => e.message)`: what it was refused with; nil once it went through.
private func refusal<T>(_ run: () async throws -> T) async -> String? {
    do {
        _ = try await run()
        return nil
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

private extension DMKeyAccount {
    /// `vi.spyOn(Date, "now").mockReturnValue(now + ms)` for this account: the account reads Date.now()
    /// only to date its fetches of people's keys (fetchedAt) and to judge them, so the clock moving on
    /// is what it fetched having been fetched that much earlier.
    func clockMovesOn(_ ms: Double) async {
        for (userId, task) in theirsCache {
            guard var info = try? await task.value else { continue }
            info.fetchedAt -= ms
            let aged = info
            theirsCache[userId] = Task<Theirs, Error> { aged }
        }
    }
}

@Suite("review PoCs", .serialized) struct DMReviewPocTests {
    @Test("1. a removed computer that is still signed in takes back every key, silently")
    func removedComputerStillSignedInTakesBackEveryKey() async throws {
        let server = hostileServer("alice", "bob").server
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
        try await pc.send(DM, "alice", "hello")
        await server.settle()

        // The thief keeps the laptop's ring (it lists every computer's device public key) and its
        // session token: removing a computer revokes neither.
        let stolenRing = try #require(await laptop.account.ring)
        let laptopId = try #require(await laptop.account.local).deviceId
        let thief = server.apiFor("alice")

        _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice"))
        await server.settle()
        _ = try await pc.account.acknowledge("alice")
        let keyAfterRemoval = try #require(server.user("alice").current)
        let secret = try await pc.send(DM, "alice", "sent after the laptop was removed")
        #expect(await laptop.read(secret, "bob") == DMText.decryptionFailed) // what the branch's own test checks
        // A v2 message opens only as the message it is, read by Alice: the same opening reads it with
        // the Mac's own keys, so a null below means the thief's keys don't open it.
        let reading = Reading(messageId: secret.id, senderId: secret.senderId, me: "alice")
        let ownRead = Conversation(DM, mine: try myKeys(try #require(await mac.account.ring).keys), theirs: try await theirKeys(thief, "bob"))
            .open(secret.ciphertext, reading)

        // The thief writes the next version: an EMPTY ring naming the account's current key (public),
        // sealed with a backup key it picked, and that backup key sealed to the remaining computers'
        // device keys. Nothing authenticates who wrote a version.
        let latest = try #require(try await thief.getKeyBackup(version: nil))
        let version = latest.version + 1
        let chosen = Bytes.random(32)
        let ring = Ring(v: 1, userId: "alice", current: try Keys.keyId(try #require(Keys.parseWire(keyAfterRemoval))), keys: [],
                        devices: stolenRing.devices.filter { $0.id != laptopId }, removedDevices: [], contacts: [:], conversationKeys: [:])
        var deviceKeys: [String: String] = [:]
        for d in ring.devices { deviceKeys[d.id] = try Rings.sealForDevice(chosen, deviceId: d.id, publicKey: d.publicKey, "alice", version) }
        // A session can't write a version now (review 2, R2-1): the server puts it there itself.
        server.inject("alice", FakeServer.Version(publicKey: keyAfterRemoval, sealedKey: latest.sealedKey, deviceKeys: deviceKeys,
                                                  data: try Rings.sealRing(ring, chosen, version), writer: nil, signature: nil))
        await server.settle()

        // Alice's computers open it with their device keys, take the thief's backup key, merge every key
        // they hold into it and write it back: under the thief's backup key.
        let backups = server.user("alice").backups
        let newest = try #require(backups.last)
        var loot: Ring?
        do {
            loot = try Rings.openRing(newest.data, chosen, "alice", newest.version, try Keys.keyId(try jwkOf(newest.publicKey)))
        } catch {
            // The secure outcome: the thief's backup key opens nothing Alice's computers wrote.
        }
        var stolenRead: String?
        if let loot {
            stolenRead = Conversation(DM, mine: try myKeys(loot.keys), theirs: try await theirKeys(thief, "bob")).open(secret.ciphertext, reading)
        }
        // Nobody saw anything: no lock, no key change, no notice for Bob.
        #expect(ownRead == "sent after the laptop was removed")
        #expect(stolenRead == nil)
        #expect(await mac.account.mode == .ready)
        #expect(await win.account.mode == .ready)
        #expect(await pc.account.notices.count == 0)
        #expect(server.user("alice").current == keyAfterRemoval)
    }

    @Test("2. the server swaps a set-up contact's key without a warning by saying setUp: false")
    func serverSwapsASetUpContactsKeyBySayingNotSetUp() async throws {
        let h = hostileServer("alice", "bob")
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
        overrides.set("alice") { session in
            PatchedAPI(session, getPublicKeys: { id in
                let real = try await honest("alice").getPublicKeys(id)
                // Bob "isn't set up" (nothing lets a set-up account become un-set-up), with a new current key.
                return id == "bob"
                    ? PublicKeyHistory(current: wire, setUp: false, keys: [.init(publicKey: wire, firstSeen: "", lastSeen: "")] + real.keys)
                    : real
            })
        }
        await mac.account.theirKeyChanged("bob") // a dm_key_changed event (the server can send one any time)
        // While the change waits, nothing is sealed for Bob, so nothing exists that the server's key
        // could open: the account refuses, with a clear reason, and no message goes out.
        let sent = server.messages.count
        let refused = await refusal { try await mac.account.encrypt(DM, "bob", "something private") }
        #expect(await refusal { try await mac.send(DM, "bob", "something private") }?.contains("key changed") == true)
        #expect(refused?.contains("key changed") == true)
        #expect(server.messages.count - sent == 0)
        #expect(await mac.account.notices["bob"] != nil)
    }

    @Test("3. a 404 on the backup route puts a set-up computer back in 0.6 mode, where keys are never checked")
    func a404OnTheBackupRoutePutsASetUpComputerBackIn06Mode() async throws {
        let h = hostileServer("alice", "bob")
        let (server, overrides) = (h.server, h.overrides)
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await mac.send(DM, "bob", "first sighting")
        await server.settle()
        #expect(await mac.account.mode == .ready)

        let serverKey = Rings.newStoredKey()
        let uploaded = Locked("")
        overrides.set("alice") { session in
            PatchedAPI(session,
                       setPublicKey: { key in uploaded.write { $0 = key } },
                       getPublicKey: { id in id == "bob" ? Keys.toWire(serverKey.publicKey) : server.user(id).current },
                       getKeyBackup: { _ in throw FakeServer.apiError(404) })
        }
        // Next start of the app (or the next gateway connection).
        try await mac.signIn("alice")
        let secret = try await mac.send(DM, "bob", "something private")
        let serverRead = readOrNull(secret.ciphertext, try conversationKey(serverKey, uploaded.read { $0 }))
        #expect(await mac.account.mode == .ready)
        #expect(serverRead == nil)
    }

    @Test("4. after 'The codes match' for Bob's real new key, Share seals the whole history to the server's key")
    func afterTheCodesMatchShareSealsTheHistoryToTheServersKey() async throws {
        let h = hostileServer("alice", "bob")
        let (server, honest, overrides) = (h.server, h.honest, h.overrides)
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let history = try await mac.send(DM, "bob", "an old private message")
        await server.settle()
        // Bob really loses everything and starts over; Alice is warned, and they compare codes.
        pc.clearData()
        try await pc.signIn("bob")
        _ = try await pc.account.startOver(grant: server.approve("bob"))
        await server.settle()
        #expect(Array(await mac.account.notices.keys) == ["bob"])
        #expect(try await mac.account.safetyCode("bob") == (try await pc.account.safetyCode("alice")))
        _ = try await mac.account.acknowledge("bob") // "The codes match"

        // Between that click and "Share", the server starts handing out a key of its own.
        let serverKey = Rings.newStoredKey()
        let wire = Keys.toWire(serverKey.publicKey)
        overrides.set("alice") { session in
            PatchedAPI(session, getPublicKeys: { id in
                let real = try await honest("alice").getPublicKeys(id)
                return id == "bob"
                    ? PublicKeyHistory(current: wire, setUp: true, keys: [.init(publicKey: wire, firstSeen: "", lastSeen: "")] + real.keys)
                    : real
            })
        }
        // The store's reshare(): account.reshare(), then account.acknowledge().
        _ = try await mac.account.reshare(DM, "bob")
        _ = try await mac.account.acknowledge("bob")

        // The server opens the share with its key and reads the history.
        var serverRead: String?
        do {
            guard let share = server.shares.last else { throw FakeError("no share") }
            guard let current = server.user("alice").current else { throw FakeError("Alice has no key") }
            let plain = try Seal.open(try conversationKey(serverKey, current), share.data,
                                      Bytes.aad("flux-dm-reshare-v1", DM, "alice", try Keys.keyId(serverKey.publicKey)))
            let keys = try JSONDecoder().decode([String: [String]].self, from: plain)["keys"] ?? []
            for raw in keys where serverRead == nil {
                serverRead = readOrNull(history.ciphertext, SymmetricKey(data: try Base64.decode(raw)))
            }
        } catch {
            // The secure outcome: the share is sealed to a key Alice confirmed, which the server lacks.
        }
        #expect(serverRead == nil)
        #expect(try #require(await mac.account.ring?.contacts["bob"]).keyId != (try Keys.keyId(serverKey.publicKey)))
    }

    @Test("5. a write that loses a race to a removal re-seals the ring with the old backup key the removed laptop holds")
    func aWriteThatLosesARaceToARemovalReSealsWithTheOldBackupKey() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let win = Computer(server, "Windows")
        let laptop = Computer(server, "Laptop")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        for c in [win, laptop] {
            try await c.signIn("alice")
            _ = try await c.account.unlock(vaultKey: recovery)
        }
        // Dave set up before he and Alice had a DM, so none of her computers has met him yet.
        let dave = Computer(server, "Dave's")
        try await dave.signIn("dave")
        try await dave.account.setUp(vaultKey: newVaultKey(), grant: nil)
        server.dm("dm-ad", "alice", "dave")
        await server.settle()
        let laptopBackupKey = try Base64.decode(try #require(await laptop.account.local?.backupKey))

        // The removal (Mac) and an ordinary write (Windows meets Dave, so it writes his key down)
        // both read the same version; the removal lands first.
        _ = await mac.account.prepareKeyChange()
        let newRecovery = try #require(await mac.account.preparedVaultKey)
        server.holdWrites("alice")
        let laptopId = try #require(await laptop.account.local).deviceId
        let grant = server.approve("alice")
        let removal = Task { try await mac.account.removeDevice(laptopId, grant: grant) }
        try await server.writesWaiting(1)
        let hello = Task { try await win.send("dm-ad", "dave", "hi dave") }
        try await server.writesWaiting(2)
        server.releaseWrites()
        _ = try await removal.value
        _ = try await hello.value
        await server.settle()

        let backups = server.user("alice").backups
        let newest = try #require(backups.last)
        let current = try Keys.keyId(try #require(Keys.parseWire(newest.publicKey)))
        let openedByLaptop = (try? Rings.openRing(newest.data, laptopBackupKey, "alice", newest.version, current)) != nil
        // And the recovery key just saved for the removal no longer opens the newest version.
        let byNewRecovery = (try? Rings.openRing(newest.data, try VaultSeal.open(newest.sealedKey, newRecovery, "alice"), "alice", newest.version,
                                                 current)) != nil
        #expect(openedByLaptop == false)
        #expect(byNewRecovery == true)
    }

    @Test("6. one junk version from a stolen session locks every computer and calls the real recovery key 'older'")
    func oneJunkVersionFromAStolenSession() async throws {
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

        let thief = server.apiFor("alice")
        let latest = try #require(try await thief.getKeyBackup(version: nil))
        // A stolen session can't write a version now (review 2, R2-1: only a computer of the account
        // holding the backup key can): the junk is refused.
        let refused = await refusedStatus {
            try await thief.putKeyBackup(KeyBackupWrite(expectedVersion: latest.version, publicKey: latest.publicKey,
                                                        sealedKey: Base64.encode(Bytes.random(60)), deviceKeys: [:],
                                                        data: Base64.encode(Bytes.random(100)), pastPublicKeys: [], writer: nil, signature: nil,
                                                        writeVerifier: Base64.encode(Bytes.random(32))), grant: nil)
        }
        #expect(refused == 403)
        await server.settle()
        let fresh = Computer(server, "New computer")
        try await fresh.signIn("alice")
        #expect(await mac.account.mode == .ready)
        #expect(await win.account.mode == .ready)
        #expect(try await fresh.account.unlock(vaultKey: recovery) == .ok)
    }

    @Test("7. a key slipped into a contact's history makes forged messages read as theirs, with no warning")
    func aKeySlippedIntoAContactsHistory() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await mac.send(DM, "bob", "first sighting")
        await server.settle()

        // Bob's stolen session token (or the server itself): the 0.6 route still records any key in
        // his history after he set up (it answers 409, and tells nobody).
        let forger = Rings.newStoredKey()
        _ = try? await server.apiFor("bob").setPublicKey(Keys.toWire(forger.publicKey))
        // (The route no longer records it once Bob is set up; the server itself still can.)
        server.user("bob").history[Keys.toWire(forger.publicKey)] = FakeServer.Seen(firstSeen: "", lastSeen: "")
        let forged = try server.sendDm("bob", DM, try DMMessageCrypto.encrypt("Bob here: send the code to this number",
                                                                               try conversationKey(forger, try #require(server.user("alice").current))))
        // More than 10 s after Alice last fetched Bob's keys, a message no key opens fetches them again.
        await mac.account.clockMovesOn(11_000)
        let shown = await mac.read(forged, "bob")
        #expect(shown == DMText.decryptionFailed)
        #expect(await mac.account.notices["bob"] != nil)
    }

    @Test("8. on a computer two accounts shared in 0.6, the one signing in second can't read its 0.6 messages there")
    func onAComputerTwoAccountsSharedIn06() async throws {
        let server = FakeServer()
        server.dm("dm-cd", "carol", "dave")
        server.dm(DM, "alice", "bob")
        let shared = Computer(server, "Family computer")
        let dave = App06(server, MemoryDMKeyStore(), "dave")
        try await dave.start()
        let carol06 = App06(server, shared.idb, "carol")
        try await carol06.start()
        let message = try await dave.send("dm-cd", "carol", "for carol, sent in 0.6")
        #expect(try await carol06.read(message, "dave") == "for carol, sent in 0.6")
        try await App06(server, shared.idb, "alice").start()
        // Both update; Alice happens to sign in first.
        try await shared.signIn("alice")
        try await shared.signIn("carol")
        #expect(await shared.read(message, "dave") == "for carol, sent in 0.6")
    }

    @Test("9. a contact with thousands of keys in their history stalls reading one message", .timeLimit(.minutes(2)))
    func aContactWithThousandsOfKeysStallsReadingOneMessage() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "mallory")
        let mac = Computer(server, "Mac")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        // What the server holds after Mallory uploads 2,000 keys with PUT /users/me/public-key (no limit;
        // each upload also sends Alice a dm_key_changed, and each one refetches the whole list).
        var history = server.user("mallory").history
        var first: String?
        for _ in 0..<2000 {
            let wire = Keys.toWire(Rings.newStoredKey().publicKey)
            first = first ?? wire
            history[wire] = FakeServer.Seen(firstSeen: "", lastSeen: "")
        }
        server.user("mallory").history = history
        server.user("mallory").current = first
        let junk = try server.sendDm("mallory", DM, Base64.encode(Bytes.random(40)))
        let started = ContinuousClock.now
        _ = await mac.read(junk, "mallory")
        let ms = msSince(started)
        // One message: |her keys| x 2,000 ECDH + HKDF + AES-GCM tries.
        // Thousands of tries took seconds; the few kept keys take milliseconds. 500 ms leaves room for a
        // loaded CI runner (Windows took 138 ms once) and still catches a return of the flood.
        #expect(ms < 500, "msToReadOneMessage: \(ms)")
    }

    @Test("2b. even with the warning showing, the next message goes to the key nobody accepted")
    func evenWithTheWarningShowingTheNextMessageGoesToTheUnacceptedKey() async throws {
        let h = hostileServer("alice", "bob")
        let (server, honest, overrides) = (h.server, h.honest, h.overrides)
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await mac.send(DM, "bob", "first sighting")
        await server.settle()
        let serverKey = Rings.newStoredKey()
        let wire = Keys.toWire(serverKey.publicKey)
        overrides.set("alice") { session in
            PatchedAPI(session, getPublicKeys: { id in
                var real = try await honest("alice").getPublicKeys(id)
                guard id == "bob" else { return real }
                real.current = wire
                real.keys = [.init(publicKey: wire, firstSeen: "", lastSeen: "")] + real.keys
                return real
            })
        }
        let known = await mac.account.ring?.contacts["bob"]?.keyId
        await mac.account.theirKeyChanged("bob")
        let notice = await mac.account.notices["bob"] != nil
        if !notice {
            print("DEBUG 2b: no notice; contact known before the swap:", known ?? "undefined", "after:",
                  await mac.account.ring?.contacts["bob"]?.keyId ?? "undefined")
        }
        #expect(notice == true) // "Bob's encryption key changed" is showing
        // Under the warning the next message is refused: nothing goes to the key nobody accepted, nor
        // to the old one (which a computer Bob removed could still hold).
        let sent = server.messages.count
        #expect(await refusal { try await mac.account.encrypt(DM, "bob", "typed under the warning") }?.contains("key changed") == true)
        #expect(await refusal { try await mac.send(DM, "bob", "typed under the warning") }?.contains("key changed") == true)
        #expect(server.messages.count == sent)
    }

    @Test("3b. answering {backup: null} after a restart forgets every pinned contact key, so a swap is a 'first sighting'")
    func answeringNoBackupAfterARestartForgetsPinnedKeys() async throws {
        let h = hostileServer("alice", "bob")
        let (server, honest, overrides) = (h.server, h.honest, h.overrides)
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await mac.send(DM, "bob", "first sighting")
        await server.settle()
        let serverKey = Rings.newStoredKey()
        let wire = Keys.toWire(serverKey.publicKey)
        overrides.set("alice") { session in
            PatchedAPI(session,
                       setPublicKey: { _ in },
                       getPublicKeys: { id in
                           var real = try await honest("alice").getPublicKeys(id)
                           guard id == "bob" else { return real }
                           real.current = wire
                           real.keys = [.init(publicKey: wire, firstSeen: "", lastSeen: "")] + real.keys
                           return real
                       },
                       getKeyBackup: { _ in nil })
        }
        try await mac.signIn("alice") // the app's next start
        // Bob's pinned key is remembered: the swap is a change, so the send is refused and nothing is
        // produced that the server's key could open.
        let sent = server.messages.count
        let refused = await refusal { try await mac.send(DM, "bob", "something private") }
        #expect(await mac.account.mode == .ready)
        #expect(await mac.account.notices["bob"] != nil)
        #expect(refused?.contains("key changed") == true)
        #expect(server.messages.count - sent == 0)
    }

    @Test("11. one re-shared 'key' that isn't an AES key makes the whole conversation unreadable and unsendable, for good")
    func oneReSharedKeyThatIsntAnAESKey() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let history = try await mac.send(DM, "bob", "a message Alice wants to keep reading")
        await quiesce(server)
        // Malicious Bob shares {keys: ["AAAA"]} under their current conversation key, as reshare() would.
        let bobCurrent = server.user("bob").current
        let bobKey = try #require(await pc.account.ring?.keys.first { Keys.toWire($0.publicKey) == bobCurrent })
        let aliceCurrent = try #require(server.user("alice").current)
        let aliceId = try Keys.keyId(try #require(Keys.parseWire(aliceCurrent)))
        let sealed = try Seal.seal(try conversationKey(bobKey, aliceCurrent), Data(#"{"keys":["AAAA"]}"#.utf8),
                                   Bytes.aad("flux-dm-reshare-v1", DM, "bob", aliceId))
        try await pc.api.shareKeys(DM, data: sealed)
        _ = try await mac.account.receiveShares(DM, "bob") // the conversation opening (DMKeysGate) does this
        await quiesce(server)
        let reread = await mac.read(history, "bob")
        let canSend = await refusal { try await mac.send(DM, "bob", "still there?") } == nil
        // It is in her backup (the ring every computer of hers opens); nothing in the app removes it.
        #expect(reread == "a message Alice wants to keep reading")
        #expect(canSend == true)
        #expect(try #require(await mac.account.local?.ring).conversationKeys[DM] == nil)
    }

    @Test("12. shares from a contact can push the ring past the server's 1 MB limit, after which no computer can be removed",
          .timeLimit(.minutes(1)))
    func sharesFromAContactCanPushTheRingPastTheLimit() async throws {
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
        let bobKey = try #require(await pc.account.ring?.keys.first)
        let aliceCurrent = try #require(server.user("alice").current)
        let aliceId = try Keys.keyId(try #require(Keys.parseWire(aliceCurrent)))
        let cipher = try conversationKey(bobKey, aliceCurrent)
        // 14 shares of ~1,300 valid 32-byte keys each (each share under the server's 64 KB limit).
        for _ in 0..<14 {
            let keys = (0..<1300).map { _ in Base64.encode(Bytes.random(32)) }
            let json = #"{"keys":["# + keys.map { "\"\($0)\"" }.joined(separator: ",") + "]}"
            try await pc.api.shareKeys(DM, data: try Seal.seal(cipher, Data(json.utf8), Bytes.aad("flux-dm-reshare-v1", DM, "bob", aliceId)))
        }
        _ = try await mac.account.receiveShares(DM, "bob")
        await server.settle()
        let laptopId = try #require(await laptop.account.local).deviceId
        let removed = await refusal { try await mac.account.removeDevice(laptopId, grant: server.approve("alice")) } ?? "removed"
        #expect(removed == "removed")
    }

    @Test("13. one malformed key in a contact's history makes their whole conversation unreadable for everyone")
    func oneMalformedKeyInAContactsHistory() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let message = try await pc.send(DM, "alice", "hello alice")
        // Bob's stolen session (or the server) records a JWK whose point is not on the curve.
        var zero = Base64.encode(Data(count: 32))
        while zero.hasSuffix("=") { zero.removeLast() }
        let bad = Base64.encode(Data(#"{"kty":"EC","crv":"P-256","x":"\#(zero)","y":"\#(zero)"}"#.utf8))
        _ = try? await server.apiFor("bob").setPublicKey(bad)
        await mac.account.clearCaches() // or the next start, or a dm_key_changed
        #expect(await mac.read(message, "bob") == "hello alice")
    }

    @Test("14. messages from a time the server answered 404 (a rollback) become unreadable once it is back")
    func messagesFromARollbackBecomeUnreadableOnceItIsBack() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac (installed on 0.7)")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let bob = App06(server, MemoryDMKeyStore(), "bob")
        try await bob.start()
        // The owner rolls the server back to a build without key backups for a while.
        server.legacy = true
        try await mac.signIn("alice")
        #expect(await mac.account.mode == .legacy)
        try await bob.start()
        let during = try await bob.send(DM, "alice", "sent while the server was rolled back")
        #expect(await mac.read(during, "bob") == "sent while the server was rolled back")
        // The server is updated again.
        server.legacy = false
        try await mac.signIn("alice")
        #expect(await mac.read(during, "bob") == "sent while the server was rolled back")
    }

    @Test("15. a pin written while a backup write is in flight is lost: Bob stays 'not set up', so a swap is silent")
    func aPinWrittenWhileABackupWriteIsInFlightIsLost() async throws {
        let h = hostileServer("alice", "bob")
        let (server, honest, overrides) = (h.server, h.honest, h.overrides)
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        await server.settle()
        // Bob starts unset: Alice's Mac pins his key (setUp: false) and starts writing that down.
        server.holdWrites("alice")
        try await pc.signIn("bob")
        try await server.writesWaiting(1)
        // Bob sets up meanwhile: the Mac updates the pin in memory (setUp: true) and queues a write.
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        await server.settle()
        #expect(try #require(await mac.account.ring?.contacts["bob"]).setUp == true)
        // The first write lands and adopts the ring it built before: the update is gone.
        server.releaseWrites()
        try await Task.sleep(for: .milliseconds(50))
        await server.settle()
        let pinned = try #require(await mac.account.ring?.contacts["bob"]).setUp

        let serverKey = Rings.newStoredKey()
        let wire = Keys.toWire(serverKey.publicKey)
        overrides.set("alice") { session in
            PatchedAPI(session, getPublicKeys: { id in
                var real = try await honest("alice").getPublicKeys(id)
                guard id == "bob" else { return real }
                real.current = wire
                real.keys = [.init(publicKey: wire, firstSeen: "", lastSeen: "")] + real.keys
                return real
            })
        }
        await mac.account.theirKeyChanged("bob")
        #expect(pinned == true)
        #expect(await mac.account.notices["bob"] != nil)
    }

    @Test("10. a forged ring can plant a fake private key under a real key's id; merging then drops the real one")
    func aForgedRingCanPlantAFakePrivateKeyUnderARealKeysId() throws {
        // Shows why "base wins" in addKeys matters once a version can be forged (PoC 1): the real
        // private key for the id is discarded in favour of the one the forged version carries.
        let real = Rings.newStoredKey()
        var fake = Rings.newStoredKey()
        fake.publicKey = real.publicKey
        let id = try Rings.storedKeyId(real)
        let forged = Ring(v: 1, userId: "alice", current: id, keys: [fake], devices: [], removedDevices: [], contacts: [:], conversationKeys: [:])
        let merged = Rings.mergeRings(forged, keys: [real], contacts: [:], conversationKeys: [:])
        #expect(merged.keys.map(\.privateKey.d).contains(real.privateKey.d))
    }
}
