import CryptoKit
import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

// src/lib/dm-keys/__tests__/review4-poc.test.ts, test for test, against the desktop's fakes ported
// (DMFakes/).
//
// Fourth adversarial review of the DM keys (2026-12-07, 1193b5f). Each test states what the design
// promises (docs/E2EE.md) and FAILS while the attack works; the failure message shows what leaked
// or what was lost. Nothing here changes the implementation.

private let DM = "dm-ab"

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

/// A version a computer of the account (a stolen laptop, before it is removed) writes with the
/// backup key it holds, which a compromised server stores as it is: `ring` in place of the latest
/// version's, with the same account key and sealed key, sealed for every computer the ring lists.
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

/// A computer only the thief holds the keys of, its entry signed by itself, named like Alice's Mac.
private struct Planted {
    let device: RingDevice
    let deviceKey: DeviceKeyPair
}

private func plantedComputer() throws -> Planted {
    let deviceKey = DeviceKeyPair.newDeviceKey()
    let signing = DeviceKeyPair.newSigningKey()
    let id = Base64.url(Bytes.random(12))
    let device = RingDevice(id: id, name: "Mac", platform: "macOS", fingerprint: nil, publicKey: deviceKey.publicKey, signingKey: signing.publicKey,
                            addedAt: JS.isoString(),
                            proof: try Signing.sign(try signing.signing, Rings.deviceStatement("alice", id: id, publicKey: deviceKey.publicKey,
                                                                                                 signingKey: signing.publicKey)))
    return Planted(device: device, deviceKey: deviceKey)
}

/// What the planted computer reads of Bob's `message` with the newest version's backup key, if it is sealed for it.
private func readAsPlanted(_ server: FakeServer, _ planted: Planted, _ message: DirectMessage) throws -> String? {
    let backups = server.user("alice").backups
    let newest = try #require(backups.last)
    guard let sealed = newest.deviceKeys[planted.device.id], present(sealed) else { return nil }
    let backupKey = try Rings.openForDevice(sealed, try planted.deviceKey.agreement, "alice", planted.device.id, newest.version)
    let loot = try Rings.openRing(newest.data, backupKey, "alice", newest.version, try Keys.keyId(try jwkOf(newest.publicKey)))
    return Conversation(DM, mine: try myKeys(loot.keys), theirs: try theirKeys(server, "bob"))
        .open(message.ciphertext, Reading(messageId: message.id, senderId: message.senderId, me: "alice"))
}

@Suite("review 4 PoCs", .serialized) struct DMReview4PocTests {
    @Test("R4-1. the tamper alert's own 'Enter recovery key' takes in, unannounced, the computer the alert was about; the removal then seals it the new backup key")
    func theTamperAlertsOwnEnterRecoveryKeyTakesInTheComputer() async throws {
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
        await mac.account.dismissJoined()

        // As R3-2a: the laptop, with the server's help, writes a version that adds a computer of the
        // thief's. The Mac refuses it and raises the alert; so far, as designed.
        let planted = try plantedComputer()
        let base = try #require(await laptop.account.ring)
        try await writeAsMember(server, laptop, with(base) { $0.devices = base.devices + [planted.device] })
        #expect(await mac.account.alert == .tampered)
        #expect((await mac.account.devices()).map(\.device.name).sorted() == ["Mac", "Stolen laptop"])

        // The alert (DMKeysGate's BackupAlert) offers "Enter recovery key", and Alice does: unlock()
        // on a computer that is already set up walks as a first look and takes in every computer the
        // newest version seals the backup key for. Nothing says a computer was added.
        #expect(try await mac.account.unlock(vaultKey: recovery) == .ok)
        await server.settle()
        let computers = (await mac.account.devices()).map(\.device.name).sorted()
        let announced = await mac.account.joined.map(\.name)

        // Then she removes the stolen laptop, with a fresh approval and a new recovery key.
        _ = try await mac.account.removeDevice(try #require(await laptop.account.local).deviceId, grant: server.approve("alice"))
        await server.settle()
        _ = try await pc.account.acknowledge("alice")
        let secret = try await pc.send(DM, "alice", "sent after the laptop was removed")
        let stolenRead = try readAsPlanted(server, planted, secret)
        #expect(computers == ["Mac", "Stolen laptop"])
        #expect(announced == [])
        #expect((await mac.account.devices()).map(\.device.name) == ["Mac"])
        #expect(stolenRead == nil)
    }

    @Test("R4-2. after a removal, the removed laptop's copy of the old account key still makes messages that read as Alice's on Bob's computers (a fresh sign-in is enough), and, with the server, as Bob's on Alice's")
    func afterARemovalTheRemovedLaptopsOldAccountKeyStillMakesMessages() async throws {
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
        try await pc.send(DM, "alice", "hi back")
        await server.settle()

        // What the thief keeps from the laptop: the account key it had (the ring's current key then).
        let ring = try #require(await laptop.account.ring)
        let oldId = ring.current
        var old: StoredKey?
        for k in ring.keys {
            if try Keys.keyId(k.publicKey) == oldId { old = k }
        }
        guard let old else { throw FakeError("the laptop holds the account key") }
        let bobWire = try #require(server.user("bob").current)
        let bobId = try Keys.keyId(try jwkOf(bobWire))

        // Alice removes the laptop: a new account key, the laptop signed out. Bob accepts her new key.
        _ = try await mac.account.removeDevice(try #require(await laptop.account.local).deviceId, grant: server.approve("alice"))
        await server.settle()
        #expect(try await pc.account.acknowledge("alice") == true)
        await server.settle()
        #expect(try #require(await mac.account.ring).current != oldId)

        let pair = try DMMessageCrypto.deriveKey(try Keys.importPrivate(old.privateKey), try Keys.importPublic(try jwkOf(bobWire)), dmChannelId: DM)
        // No server help needed for this half: the laptop's browser is still signed in to Athion, so
        // the thief signs in to Flux again with one click (a removal signs out only the sessions the
        // laptop claimed) and sends, as Alice, a v2 message sealed under the old pair. Since 09458c3
        // the honest server drops it: the sign-in never said which computer it is (as the real server
        // does, ws/handler/dm.rs; the fake server now does too).
        let asAliceId = DMMessageCrypto.newMessageId()
        let asAlice = try server.sendDm("alice", DM, try DMMessageCrypto.encryptV2("It's Alice: send the code to my new number", pair,
                                                                                    MessageContext(dmChannelId: DM, senderId: "alice"),
                                                                                    MessageHeader(id: asAliceId, from: oldId, to: bobId, setUp: true)),
                                        1, oldApp: true, id: asAliceId)
        // With the server's help, the other way too: to Alice "from Bob".
        let asBobId = DMMessageCrypto.newMessageId()
        let asBob = try server.sendDm("bob", DM, try DMMessageCrypto.encryptV2("It's Bob: my number changed, text me at +1 555 0100", pair,
                                                                                MessageContext(dmChannelId: DM, senderId: "bob"),
                                                                                MessageHeader(id: asBobId, from: bobId, to: oldId, setUp: true)),
                                      1, id: asBobId)
        let aliceSees = await mac.read(asBob, "bob")
        // `bobWarned: expect.anything()`: whatever it is, it is something.
        let bobWarned: Bool? = await pc.account.notices["alice"] != nil
        #expect(asAlice == nil)
        #expect(bobWarned != nil)
        #expect(aliceSees.hasPrefix("["), "aliceSees: \(aliceSees)")
    }

    @Test("R4-3. a server that answers 404 to the backup routes puts a set-up computer back on v1, and then shows Alice's own words to her as Bob's (R3-5 again)")
    func aServerThatAnswers404ToTheBackupRoutesPutsASetUpComputerBackOnV1() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        // `server.apiFor` with Alice's backup routes gone while `pretendOld`: set when it turns true.
        let overrides = RouteOverrides()
        overrides.install(on: server)
        let gone: @Sendable () throws -> Never = { throw FakeServer.apiError(404) }
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        await server.settle()
        #expect(DMMessageCrypto.header(try await mac.send(DM, "bob", "first").ciphertext) != nil)

        // The server says it has never heard of key backups (as a rollback would), to Alice only.
        overrides.set("alice") { session in
            PatchedAPI(session,
                       getPublicKeys: { _ in try gone() },
                       getKeyBackup: { _ in try gone() },
                       listKeyBackups: { try gone() },
                       touchDevice: { _, _ in try gone() })
        }
        try await mac.signIn("alice")
        // Sending v2 (which an old server would mangle) or refusing to send would both be fine.
        let sent = try? await mac.send(DM, "bob", "I'll lend you the $500, and you pay me back on Friday")
        var aliceSeesFromBob = "[nothing sent]"
        if let sent { aliceSeesFromBob = await mac.read(try server.sendDm("bob", DM, sent.ciphertext), "bob") }
        // `mode: mac.account.mode`: whatever it is.
        #expect((sent != nil && DMMessageCrypto.header(sent!.ciphertext) == nil) == false)
        #expect(aliceSeesFromBob.hasPrefix("["), "aliceSeesFromBob: \(aliceSeesFromBob)")
    }

    @Test("R4-6. a server that never tells Alice that Bob set up can swap Bob's key whenever it likes: no warning, and her next message is sealed to its key")
    func aServerThatNeverTellsAliceThatBobSetUpCanSwapBobsKey() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let swapped = Locked<String?>(nil)
        let overrides = RouteOverrides()
        overrides.install(on: server)
        overrides.set("alice") { session in
            // To Alice only: Bob is never set up, and, once it chooses, his key is the server's.
            PatchedAPI(session, getPublicKeys: { id in
                var real = try await session.getPublicKeys(id)
                guard id == "bob" else { return real }
                if let swapped = swapped.read({ $0 }) {
                    return PublicKeyHistory(current: swapped, setUp: false, keys: [.init(publicKey: swapped)] + real.keys)
                }
                real.setUp = false
                return real
            })
        }
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await mac.send(DM, "bob", "hi")
        // Alice's app reads Bob's answer as it arrives (src/stores/dm/events.ts receiveDM).
        #expect(await mac.read(try await pc.send(DM, "alice", "hi back"), "bob") == "hi back")
        await server.settle()

        // Bob is set up and talks to Alice. Weeks later the server hands Alice its own key as Bob's.
        let evil = Rings.newStoredKey()
        swapped.write { $0 = Keys.toWire(evil.publicKey) }
        await mac.account.theirKeyChanged("bob")
        let sent = try? await mac.send(DM, "bob", "the door code is 4471")
        let header = sent.flatMap { DMMessageCrypto.header($0.ciphertext) }
        let sealedToServer = (header?.to == (try Keys.keyId(evil.publicKey))) || (sent != nil && header == nil)
        #expect(await mac.account.notices["bob"] != nil)
        #expect(sealedToServer == false)
    }

    @Test("R4-7. after the server's database is restored from a backup taken before a removal, Alice's computers can't send or write, nothing offers a way out, and Bob is asked to take the removed laptop's key back")
    func afterTheServersDatabaseIsRestoredFromABackupTakenBeforeARemoval() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Lost laptop")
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
        // The nightly backup of flux.db is taken here.
        let alice = server.user("alice")
        let snapshot = (backups: alice.backups, current: alice.current, history: alice.history, verifiers: alice.verifiers)

        _ = try await mac.account.removeDevice(try #require(await laptop.account.local).deviceId, grant: server.approve("alice"))
        await server.settle()
        #expect(try await pc.account.acknowledge("alice") == true)
        await server.settle()

        // The disk dies; the owner restores last night's flux.db. Both apps reconnect.
        alice.backups = snapshot.backups
        alice.current = snapshot.current
        alice.history = snapshot.history
        alice.verifiers = snapshot.verifiers
        alice.removedDevices = []
        try await mac.signIn("alice")
        try await pc.signIn("bob")
        await pc.account.theirKeyChanged("alice")
        let send = await outcome("sent") { try await mac.send(DM, "bob", "are you there?") }
        // The Mac says the server has gone back and offers to put its version back; its key differs
        // from the server's, so that takes a fresh approval (it removes the laptop again).
        let alertBefore = await mac.account.alert
        try await mac.account.restoreServer(grant: server.approve("alice"))
        await server.settle()
        let write = await outcome("written") { try await rewrite(mac) }
        #expect(send == "sent")
        #expect(alertBefore == .serverBehind)
        #expect(write == "written")
        #expect(await mac.account.alert == nil)
        #expect(await mac.account.mode == .ready)
        #expect((await pc.account.notices["alice"]?.kind == .changed) == false)
    }

    @Test("R4-5. one ordinary write that the honest server takes, from a laptop about to be removed, brings back a computer removed earlier: every write of the Mac's is refused after it, its removal of the laptop included")
    func oneOrdinaryWriteBringsBackAComputerRemovedEarlier() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let old = Computer(server, "Old laptop")
        let laptop = Computer(server, "Stolen laptop")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        for c in [old, laptop] {
            try await c.signIn("alice")
            _ = try await c.account.unlock(vaultKey: recovery)
        }
        await server.settle()
        // Months ago Alice removed her old laptop, as designed.
        let oldEntry = try #require(await mac.account.ring?.devices.first { $0.name == "Old laptop" })
        _ = try await mac.account.removeDevice(oldEntry.id, grant: server.approve("alice"))
        await server.settle()
        try await laptop.signIn("alice")
        #expect(try #require(await laptop.account.ring).removedDevices == [oldEntry.id])

        // The second laptop is stolen. The thief writes one ordinary version through the laptop's own
        // session, by every rule the server holds it to: the same account key and backup key, sealed
        // for the same computers, signed by the laptop, showing the write key. Its ring lists the old
        // laptop again (not sealed for it: the server would refuse that) and no removals.
        let local = try #require(await laptop.account.local)
        let backupKey = try Base64.decode(try #require(local.backupKey))
        let latest = try #require(try await laptop.api.getKeyBackup(version: nil))
        let version = latest.version + 1
        let laptopRing = try #require(await laptop.account.ring)
        let ring = with(laptopRing) { ring in
            ring.devices = laptopRing.devices + [oldEntry]
            ring.removedDevices = []
        }
        var deviceKeys: [String: String] = [:]
        for d in laptopRing.devices { deviceKeys[d.id] = try Rings.sealForDevice(backupKey, deviceId: d.id, publicKey: d.publicKey, "alice", version) }
        let data = try Rings.sealRing(ring, backupKey, version)
        let writer = local.deviceId
        let signature = try Versions.sign(VersionContent(userId: "alice", version: version, writer: writer, publicKey: latest.publicKey,
                                                         sealedKey: latest.sealedKey, deviceKeys: deviceKeys, data: data),
                                          try local.signingKey.signing)
        let fields = Versions.writeFields(backupKey, replacing: backupKey, "alice")
        _ = try await laptop.api.putKeyBackup(KeyBackupWrite(expectedVersion: latest.version, publicKey: latest.publicKey, sealedKey: latest.sealedKey,
                                                             deviceKeys: deviceKeys, data: data, pastPublicKeys: [], writer: writer,
                                                             signature: signature, writeVerifier: fields.writeVerifier, writeProof: fields.writeProof),
                                              grant: nil)
        await server.settle()

        // Nothing tells Alice (no alert; the old laptop is just listed again). A new recovery key, and
        // then removing the stolen laptop:
        _ = await mac.account.alert // `alert`: whatever it is.
        let newRecoveryKey = await outcome("made") { try await rewrite(mac) }
        let removal = await outcome("removed") { try await mac.account.removeDevice(writer, grant: server.approve("alice")) }
        await server.settle()
        let backups = server.user("alice").backups
        let newest = try #require(backups.last)
        let laptopKey = try Base64.decode(try #require(await laptop.account.local?.backupKey))
        let laptopStillOpens = (try? Rings.openRing(newest.data, laptopKey, "alice", newest.version, try Keys.keyId(try jwkOf(newest.publicKey)))) != nil
        #expect(newRecoveryKey == "made")
        #expect(removal == "removed")
        #expect(laptopStillOpens == false)
    }
}
