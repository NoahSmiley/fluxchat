import CryptoKit
import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

// Review P1 (and the desktop's D1): a contact entry whose key isn't the one its id names. A
// stolen computer writes Bob's entry as {keyId: Bob's real key, publicKey: the thief's key E},
// signed by itself while it is still in the account: no computer of Alice's takes it in, signs it
// as its own, keeps it, or counts E as Bob's, and each that sees it says the backup was tampered
// with. And P7: what the ring holds is compared by code unit, as the desktop compares.

private let DM = "dm-ab"

private struct Alice {
    let server: FakeServer
    let mac: Computer
    let stolen: Computer
    let bob: Computer
    let vault: String
    /// Bob's real key, as the server hands it out, and its id.
    let bobWire: String
    let bobId: String
}

/// Alice's Mac (set up, Bob's key kept and in her ring) and her stolen laptop, still in the
/// account; Bob set up on his PC.
private func alice() async throws -> Alice {
    let server = FakeServer()
    server.dm(DM, "alice", "bob")
    let vault = newVaultKey()
    let bob = Computer(server, "Bob's PC")
    try await bob.signIn("bob")
    try await bob.account.setUp(vaultKey: newVaultKey(), grant: nil)
    let mac = Computer(server, "Mac")
    try await mac.signIn("alice")
    try await mac.account.setUp(vaultKey: vault, grant: nil)
    // Alice writes to Bob: his key is kept for her, and her next version holds it.
    _ = try await mac.send(DM, "bob", "hello bob")
    await mac.idle()
    let stolen = Computer(server, "Stolen laptop")
    try await stolen.signIn("alice")
    #expect(try await stolen.account.unlock(vaultKey: vault) == .ok)
    await server.settle()
    let bobWire = try #require(server.user("bob").current)
    let bobId = try #require(Keys.wireKeyId(bobWire))
    return Alice(server: server, mac: mac, stolen: stolen, bob: bob, vault: vault, bobWire: bobWire, bobId: bobId)
}

/// E: a key the thief holds.
private func thiefKey() -> (wire: String, pair: KeyPairJWK) {
    let pair = Keys.newPair()
    return (Keys.toWire(pair.publicKey), pair)
}

/// Bob's entry as the thief writes it: his real key's id, E's text, signed by the stolen computer.
private func lyingEntry(_ a: Alice, _ e: String) async throws -> ContactKey {
    let local = try #require(await a.stolen.account.local)
    var entry = ContactKey(keyId: a.bobId, publicKey: e, setUp: true, seenAt: try Rings.after(nil), by: local.deviceId)
    entry.sig = try Signing.sign(try local.signingKey.signing, Rings.contactStatement("alice", "bob", entry))
    return entry
}

extension DMKeyAccount {
    /// Test only: an entry kept on this computer as a build before the check could have kept it.
    func keepUnchecked(_ userId: String, _ c: ContactKey) {
        state.contacts[userId] = c
    }
}

@Suite(.serialized) struct DMContactKeyIdTests {
    @Test("a stolen computer's entry naming Bob's key with its own is taken nowhere, and the backup is called tampered with")
    func aLyingEntryIsTakenNowhere() async throws {
        let a = try await alice()
        let (e, _) = thiefKey()
        var ring = try #require(await a.stolen.account.ring)
        ring.contacts["bob"] = try await lyingEntry(a, e)
        // The thief's is the next version (by the time its write returns, a computer of Alice's may
        // have written over it already).
        let thiefs = try #require(a.server.user("alice").backups.last).version + 1
        #expect(try await ordinaryWrite(a.stolen, ring) == true)
        await a.server.settle()
        await a.mac.idle()
        await a.stolen.idle()

        // The Mac walked to the thief's version: Bob's entry is still his real key, and it says so.
        let kept = try #require(await a.mac.account.contacts()["bob"])
        #expect(kept.keyId == a.bobId && kept.publicKey == a.bobWire)
        #expect(await a.mac.account.alert == .tampered)
        #expect(await a.mac.account.ring?.contacts["bob"]?.publicKey != e)
        // The thief's version is written over (by the laptop's own app, which sees it too, or the
        // Mac's next sync, though its ring hasn't changed): the server holds the account's own ring
        // again, Bob's entry his real key.
        try await a.mac.account.sync()
        await a.server.settle()
        let latest = try #require(a.server.user("alice").backups.last)
        #expect(latest.version > thiefs)
        let held = try #require(await a.mac.account.local)
        let opened = await a.mac.account.openWith(latest, try #require(Base64.decode(try #require(held.backupKey))))
        #expect(opened?.contacts["bob"]?.publicKey == a.bobWire)

        // A new computer of Alice's, joining with her password, takes none of it either.
        let fresh = Computer(a.server, "New laptop")
        try await fresh.signIn("alice")
        #expect(try await fresh.account.unlock(vaultKey: a.vault) == .ok)
        await fresh.idle()
        let joined = await fresh.account.contacts()["bob"]
        #expect(joined == nil || joined?.publicKey == a.bobWire)

        // What Alice sends Bob is sealed to his key: he reads it.
        let sent = try await a.mac.send(DM, "bob", "after the thief")
        #expect(await a.bob.read(sent, "alice") == "after the thief")
    }

    @Test("a message sealed with the thief's key, said to be Bob's, doesn't open as his")
    func theThiefsKeyOpensNothingAsBobs() async throws {
        let a = try await alice()
        let (e, pair) = thiefKey()
        var ring = try #require(await a.stolen.account.ring)
        ring.contacts["bob"] = try await lyingEntry(a, e)
        #expect(try await ordinaryWrite(a.stolen, ring) == true)
        await a.server.settle()
        await a.mac.idle()
        // The thief seals to Alice's current key with E, and names Bob's key as the sender's.
        let current = try #require(await a.mac.account.ring?.current)
        let aliceKey = try #require(await a.mac.account.ring?.keys.first { (try? Rings.storedKeyId($0)) == current })
        let messageId = DMMessageCrypto.newMessageId()
        let pairKey = try DMMessageCrypto.deriveKey(try Keys.importPrivate(pair.privateKey), try Keys.importPublic(aliceKey.publicKey), dmChannelId: DM)
        let sealed = try DMMessageCrypto.encryptV2("forged as Bob's", pairKey, MessageContext(dmChannelId: DM, senderId: "bob"),
                                                   MessageHeader(id: messageId, from: a.bobId, to: current, setUp: true))
        let forged = a.server.forgeDm("bob", DM, sealed, messageId)
        #expect(await a.mac.read(forged, "bob") != "forged as Bob's")
    }

    @Test("removing the thief, its entries are signed as this computer's only where their key is the one their id names")
    func takingOverSignsNoLyingEntry() async throws {
        let a = try await alice()
        let (e, _) = thiefKey()
        let thief = try #require(await a.stolen.account.local).deviceId
        var ring = try #require(await a.mac.account.ring)
        ring.contacts["bob"] = try await lyingEntry(a, e)
        let out = await a.mac.account.takeOverEntries(ring, thief)
        #expect(out.contacts["bob"] == nil)
        #expect(await a.mac.account.alert == .tampered)
    }

    @Test("a lying entry isn't remembered, counted, or handed out as the key its id names")
    func rememberKeptWireAndIdsRefuseIt() async throws {
        let a = try await alice()
        let (e, _) = thiefKey()
        let lying = ContactKey(keyId: a.bobId, publicKey: e, setUp: true, seenAt: try Rings.after(nil))
        #expect(!lying.wellKeyed)
        let before = await a.mac.account.contacts()["bob"]
        try await a.mac.account.remember("bob", lying)
        #expect(await a.mac.account.contacts()["bob"] == before)
        #expect(await a.mac.account.alert == .tampered)
        #expect(await a.mac.account.idsOf(lying).isEmpty)
        #expect(await a.mac.account.keptWire(lying, a.bobId) == nil)
        // An honest entry still is.
        let honest = try #require(before)
        #expect(honest.wellKeyed)
        #expect(await a.mac.account.keptWire(honest, a.bobId) == a.bobWire)
        #expect(await a.mac.account.idsOf(honest).contains(a.bobId))
    }

    @Test("an entry kept here before the check goes at the next walk, and the backup is called tampered with")
    func aLyingEntryKeptHereGoes() async throws {
        let a = try await alice()
        let (e, _) = thiefKey()
        await a.mac.account.keepUnchecked("bob", ContactKey(keyId: a.bobId, publicKey: e, setUp: true, seenAt: try Rings.after(nil)))
        let ring = try #require(await a.mac.account.ring)
        let checked = try await a.mac.account.checkRing(ring)
        #expect(checked.contacts["bob"].map(\.wellKeyed) ?? true)
        #expect(await a.mac.account.local?.contacts["bob"] == nil)
        #expect(await a.mac.account.alert == .tampered)
    }

    @Test("a version's writer is a computer of the ring only by the very same id, not one Swift calls equal")
    func theWriterByCodeUnit() async throws {
        let a = try await alice()
        let local = try #require(await a.mac.account.local)
        var ring = try #require(await a.mac.account.ring)
        // The Mac's entry in the trusted ring under an id with a K; a version whose writer names it
        // with U+212A KELVIN SIGN in its place, signed by the Mac's key.
        let listed = "K" + local.deviceId, claimed = "\u{212A}" + local.deviceId
        #expect(listed == claimed && !same(listed, claimed))
        ring.devices = ring.devices.map { d in
            var d = d
            if same(d.id, local.deviceId) { d.id = listed }
            return d
        }
        let trusted = Trusted(ring: ring, backupKey: try #require(Base64.decode(try #require(local.backupKey))),
                              sealedKey: try #require(local.sealedKey), version: local.version)
        let otherKey = Keys.toWire(Keys.newPair().publicKey)
        func version(by writer: String) throws -> KeyBackup {
            let content = VersionContent(userId: "alice", version: local.version + 1, writer: writer, publicKey: otherKey,
                                         sealedKey: "sealed", deviceKeys: [:], data: "not the trusted key's")
            return KeyBackup(version: local.version + 1, publicKey: otherKey, sealedKey: "sealed", deviceKeys: [:], data: "not the trusted key's",
                             createdAt: Rings.nowIso(), writer: writer, signature: try Versions.sign(content, try local.signingKey.signing))
        }
        // By the very id, the writer is found and its signature holds: a new account key, excluded.
        guard case .excluded = await a.mac.account.judge(try version(by: listed), trusted, member: true) else {
            Issue.record("a version by the listed id gets past its writer")
            return
        }
        // By an id Swift calls equal, no computer of the ring wrote it.
        guard case .untrusted(leftOut: false) = await a.mac.account.judge(try version(by: claimed), trusted, member: true) else {
            Issue.record("a writer named with KELVIN SIGN was taken for the computer listed with K")
            return
        }
    }

    @Test("points and ids are compared by code unit: strings Swift calls equal aren't the same key")
    func codeUnits() {
        // U+212A KELVIN SIGN is canonically "K": equal as Swift strings, not as JavaScript's.
        let kelvin = "\u{212A}ey", k = "Key"
        #expect(kelvin == k)
        #expect(!same(kelvin, k))
        #expect(!Rings.samePoint(JWK(x: kelvin, y: "y"), JWK(x: k, y: "y")))
        #expect(Rings.samePoint(JWK(x: k, y: "y"), JWK(x: k, y: "y")))
        #expect(!Rings.samePoint(JWK(crv: "P-256", x: "x", y: kelvin), JWK(crv: "P-256", x: "x", y: k)))
    }
}
