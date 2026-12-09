import CryptoKit
import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

// src/lib/dm-keys/__tests__/review3-poc.test.ts, test for test, against the desktop's fakes ported
// (DMFakes/).
//
// Third adversarial review of the DM keys (2026-12-07, ae8afdd). Each test states what the design
// promises (docs/E2EE.md) and FAILS while the attack works; the failure message shows what leaked
// or what was lost. Nothing here changes the implementation.

private let DM = "dm-ab"

/// `parseWireKey(wire)!`: the JWK, or a throw (as using the null would) for what isn't one.
private func jwkOf(_ wire: String?) throws -> JWK {
    guard let wire, let jwk = Keys.parseWire(wire) else { throw FakeError("not a key: \(wire ?? "null")") }
    return jwk
}

/// The conversation key the holder of `privateKey` shares with whoever has `wirePublic`.
private func conversationKey(_ privateKey: StoredKey, _ wirePublic: String?) throws -> SymmetricKey {
    try DMMessageCrypto.deriveKey(try Keys.importPrivate(privateKey.privateKey), try Keys.importPublic(try jwkOf(wirePublic)), dmChannelId: DM)
}

private func readOrNull(_ ciphertext: String, _ key: SymmetricKey) -> String? {
    try? DMMessageCrypto.decrypt(ciphertext, key)
}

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

/// `promise.then(() => ok, (e) => e.message)`.
private func outcome<T>(_ ok: String, _ run: () async throws -> T) async -> String {
    do {
        _ = try await run()
        return ok
    } catch {
        return error.localizedDescription
    }
}

/// `{ ...ring, devices }` and the like: a copy of `value` changed by `change`.
private func with<T>(_ value: T, _ change: (inout T) -> Void) -> T {
    var copy = value
    change(&copy)
    return copy
}

/// What a computer of the account (here a stolen one, before it is removed) can write with the
/// backup key it holds: `ring` in place of the latest version's, with the same account key and
/// sealed key, sealed for every computer the ring lists. Put on the server directly, as R2-5 does,
/// rather than rebuilt with the laptop's signature and write key (the server takes it from the
/// laptop's own session, which holds both).
private func writeAsMember(_ server: FakeServer, _ laptop: Computer, _ ring: Ring) async throws {
    let backupKey = try Base64.decode(try #require(await laptop.account.local?.backupKey))
    let latest = try #require(try await laptop.api.getKeyBackup(version: nil))
    let version = latest.version + 1
    var deviceKeys: [String: String] = [:]
    for d in ring.devices { deviceKeys[d.id] = try Rings.sealForDevice(backupKey, deviceId: d.id, publicKey: d.publicKey, "alice", version) }
    server.inject("alice", FakeServer.Version(publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys: deviceKeys,
                                              data: try Rings.sealRing(ring, backupKey, version), writer: nil, signature: nil),
                  Versions.writeFields(backupKey, replacing: nil, "alice").writeVerifier)
    await server.settle()
}

/// Alice's Mac and Windows PC, and her laptop, which is about to be stolen; Bob to write to.
private struct ThreeComputers {
    let server: FakeServer
    let mac: Computer
    let win: Computer
    let laptop: Computer
    let recovery: String
}

private func threeComputers() async throws -> ThreeComputers {
    let server = FakeServer()
    server.dm(DM, "alice", "bob")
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
    try await mac.send(DM, "bob", "hi")
    await server.settle()
    return ThreeComputers(server: server, mac: mac, win: win, laptop: laptop, recovery: recovery)
}

/// A version only the laptop can open: a new backup key sealed for the laptop alone, the same
/// account key (so no approval is asked), signed by `signingKey` as the laptop. The server takes
/// it from the laptop's session, which shows the latest version's write key; put there directly.
private func evict(_ server: FakeServer, _ laptop: Computer, _ signingKey: P256.Signing.PrivateKey) async throws {
    let latest = try #require(try await laptop.api.getKeyBackup(version: nil))
    let version = latest.version + 1
    let backupKey = Bytes.random(32)
    let ring = try #require(await laptop.account.ring)
    let laptopId = try #require(await laptop.account.local).deviceId
    let me = try #require(ring.devices.first { $0.id == laptopId })
    let deviceKeys = [me.id: try Rings.sealForDevice(backupKey, deviceId: me.id, publicKey: me.publicKey, "alice", version)]
    let data = try Rings.sealRing(with(ring) { $0.devices = [me] }, backupKey, version)
    let signature = try Versions.sign(VersionContent(userId: "alice", version: version, writer: me.id, publicKey: latest.publicKey,
                                                     sealedKey: latest.sealedKey, deviceKeys: deviceKeys, data: data), signingKey)
    server.inject("alice", FakeServer.Version(publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys: deviceKeys, data: data,
                                              writer: me.id, signature: signature),
                  Versions.writeFields(backupKey, replacing: nil, "alice").writeVerifier)
    await server.settle()
}

@Suite("review 3 PoCs", .serialized) struct DMReview3PocTests {
    @Test("R3-2a. a computer about to be removed adds a computer of its own: the removal keeps it and seals it the new backup key")
    func aComputerAboutToBeRemovedAddsAComputerOfItsOwn() async throws {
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
        // Alice saw her laptop join.
        await mac.account.dismissJoined()

        // Before Alice notices, the thief writes one ordinary version from the laptop: the same ring
        // and keys, plus a computer whose keys only the thief holds, named like Alice's own Mac. Its
        // entry is signed by its own signing key, as a real computer's is.
        let plantedKey = DeviceKeyPair.newDeviceKey()
        let plantedSigning = DeviceKeyPair.newSigningKey()
        let plantedId = Base64.url(Bytes.random(12))
        let planted = RingDevice(id: plantedId, name: "Mac", platform: "macOS", fingerprint: nil, publicKey: plantedKey.publicKey,
                                 signingKey: plantedSigning.publicKey, addedAt: JS.isoString(),
                                 proof: try Signing.sign(try plantedSigning.signing, Rings.deviceStatement("alice", id: plantedId,
                                                                                                             publicKey: plantedKey.publicKey,
                                                                                                             signingKey: plantedSigning.publicKey)))
        let base = try #require(await laptop.account.ring)
        try await writeAsMember(server, laptop, with(base) { $0.devices = base.devices + [planted] })
        // The planted computer never wrote itself in, so the Mac doesn't take it in (nor announce it as
        // added) and says the backup was tampered with.
        #expect(await mac.account.joined.map(\.name) == [])
        #expect(await mac.account.alert == .tampered)

        // Alice removes the stolen laptop, with a fresh approval and a new recovery key.
        _ = try await mac.account.removeDevice(try #require(await laptop.account.local).deviceId, grant: server.approve("alice"))
        await server.settle()
        _ = try await pc.account.acknowledge("alice")
        let secret = try await pc.send(DM, "alice", "sent after the laptop was removed")
        // A v2 message opens only as the message it is, read by Alice: the same opening reads it with
        // the Mac's own keys, so a null below means the thief's keys don't open it.
        let reading = Reading(messageId: secret.id, senderId: secret.senderId, me: "alice")
        let ownRead = Conversation(DM, mine: try myKeys(try #require(await mac.account.ring).keys), theirs: try theirKeys(server, "bob"))
            .open(secret.ciphertext, reading)

        // The thief opens the removal's backup key with the planted computer's device key.
        let backups = server.user("alice").backups
        let newest = try #require(backups.last)
        var stolenRead: String?
        if let sealed = newest.deviceKeys[plantedId], present(sealed) {
            let stolen = try Rings.openForDevice(sealed, try plantedKey.agreement, "alice", plantedId, newest.version)
            let loot = try Rings.openRing(newest.data, stolen, "alice", newest.version, try Keys.keyId(try jwkOf(newest.publicKey)))
            stolenRead = Conversation(DM, mine: try myKeys(loot.keys), theirs: try theirKeys(server, "bob")).open(secret.ciphertext, reading)
        }
        #expect(ownRead == "sent after the laptop was removed")
        #expect((await mac.account.devices()).map(\.device.name).sorted() == ["Mac"])
        #expect(stolenRead == nil)
    }

    @Test("R3-2b. the same write plants an 'accepted' key for a contact, dated now (R2-5b's fix covers only future dates): after the removal, a server that hands it out reads what is sent, unwarned")
    func theSameWritePlantsAnAcceptedKeyDatedNow() async throws {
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
        try await Task.sleep(for: .milliseconds(5))
        let base = try #require(await laptop.account.ring)
        try await writeAsMember(server, laptop, with(base) { ring in
            // `{ ...base.contacts.bob, ... }`: Bob's entry as the laptop has it (none: nothing), these fields changed.
            var bob = base.contacts["bob"] ?? ContactKey(keyId: "", publicKey: "", setUp: false, seenAt: "")
            bob.keyId = evilId
            bob.publicKey = evilWire
            bob.setUp = true
            bob.seenAt = JS.isoString()
            bob.seen = [evilId]
            ring.contacts["bob"] = bob
        })
        // Alice removes the laptop before her Mac looks at Bob's key again.
        _ = try await mac.account.removeDevice(try #require(await laptop.account.local).deviceId, grant: server.approve("alice"))
        await server.settle()

        // From now on the server hands out the planted key as Bob's, to Alice only.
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
        if let secret { read = readOrNull(secret.ciphertext, try conversationKey(evil, server.user("alice").current)) }
        #expect(await mac.account.notices["bob"] != nil)
        #expect(read == nil)
    }

    @Test("R3-5. the server shows Alice's own words to her as Bob's, and replays them later: a message names neither its sender nor its place")
    func theServerShowsAlicesOwnWordsToHerAsBobs() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let sent = try await mac.send(DM, "bob", "I'll lend you the $500, and you pay me back on Friday")
        await server.settle()

        // The server stores Alice's ciphertext again, as sent by Bob, today; and again as Alice's, a
        // week later. It can't make up text, but it can say who said it and when.
        let asBob = try server.sendDm("bob", DM, sent.ciphertext)
        let replayed = try server.sendDm("alice", DM, sent.ciphertext)
        let aliceSeesFromBob = await mac.read(asBob, "bob")
        let bobSeesFromHimself = await pc.read(asBob, "alice")
        let aliceSeesAgain = await mac.read(replayed, "bob")
        #expect(aliceSeesFromBob.hasPrefix("["), "aliceSeesFromBob: \(aliceSeesFromBob)")
        #expect(bobSeesFromHimself.hasPrefix("["), "bobSeesFromHimself: \(bobSeesFromHimself)")
        #expect(aliceSeesAgain.hasPrefix("["), "aliceSeesAgain: \(aliceSeesAgain)")
    }

    @Test("R3-6a. one ordinary write from the laptop (no approval: the account key stays) locks the Mac and the Windows PC, and the recovery key is called 'older': only starting over helps")
    func oneOrdinaryWriteFromTheLaptopLocksTheOthers() async throws {
        let w = try await threeComputers()
        let (server, mac, win, laptop, recovery) = (w.server, w.mac, w.win, w.laptop, w.recovery)
        // The thief runs Flux on the laptop (its session and keys are there; the inspector is one
        // shortcut away in release builds) and signs one version with the laptop's signing key.
        try await evict(server, laptop, try #require(await laptop.account.local).signingKey.signing)
        try await mac.signIn("alice")
        try await win.signIn("alice")
        let unlock = try await mac.account.unlock(vaultKey: recovery)
        let modes = [await mac.account.mode, await win.account.mode]
        // The thief's version seals the backup key for the laptop alone, and the server drops what a
        // computer its latest version doesn't seal sends: the Mac says so rather than send into nothing.
        let refused = await outcome("sent") { try await mac.send(DM, "bob", "still here") }
        // Removing the laptop, as the alert says, needs no write key: its version seals the Mac again.
        _ = try await mac.account.removeDevice(try #require(await laptop.account.local).deviceId, grant: server.approve("alice"))
        await server.settle()
        let sent = await outcome("sent") { try await mac.send(DM, "bob", "still here") }
        #expect(modes == [.ready, .ready])
        #expect(unlock == .ok)
        #expect(refused != "sent")
        #expect(sent == "sent")
    }

    @Test("R3-6b. the same with only the laptop's data at rest (backup key, session): a first version swaps the laptop's signing key, and the next one is judged against that unchecked ring")
    func theSameWithOnlyTheLaptopsDataAtRest() async throws {
        let w = try await threeComputers()
        let (server, mac, win, laptop, recovery) = (w.server, w.mac, w.win, w.laptop, w.recovery)
        // Alice's computers are asleep while the thief writes two versions back to back, with what it
        // copied off the laptop's disk (the laptop's own app isn't running).
        mac.goOffline()
        win.goOffline()
        laptop.goOffline()
        let thiefSigning = DeviceKeyPair.newSigningKey()
        let laptopId = try #require(await laptop.account.local).deviceId
        let base = try #require(await laptop.account.ring)
        try await writeAsMember(server, laptop, with(base) { ring in
            ring.devices = base.devices.map { d in d.id == laptopId ? with(d) { $0.signingKey = thiefSigning.publicKey } : d }
        })
        try await evict(server, laptop, try thiefSigning.signing)
        try await mac.signIn("alice")
        try await win.signIn("alice")
        let unlock = try await mac.account.unlock(vaultKey: recovery)
        #expect([await mac.account.mode, await win.account.mode] == [.ready, .ready])
        #expect(unlock == .ok)
        #expect(await mac.account.alert == .tampered)
    }
}
