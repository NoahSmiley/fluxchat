import CryptoKit
import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

// src/lib/dm-keys/__tests__/planted-contact.test.ts, test for test, against the desktop's fakes
// ported (DMFakes/).
//
// An entry for a contact that doesn't name its own key (docs/E2EE.md, "Key changes and the safety
// code"): a stolen computer of Alice's, before it is removed, writes Bob's entry as the id of the key
// she accepted for him with a key of the thief's, while the server names an older key of Bob's that
// her Mac still counts. Unchecked, the Mac seals to the thief's key, keeps it as Bob's (the thief
// then writes as Bob), and re-shares every earlier conversation key to it; comparing safety codes
// doesn't show it, as the code is the server's current key's. Every computer takes an entry only if
// its key id is the id of its key, made as every key id is: one that isn't is never taken, kept,
// signed, written or used, and the tamper alert says so.
//
// The desktop's tests reach inside an account through a cast (`inside`); the phone's account is an
// actor whose insides `@testable` reaches, so the paths it names (remember, keptWire,
// takeOverEntries, serial and write) are called as they are.

private let DM = "dm-ab"

/// The id of a key as the server hands it out.
private func idOf(_ wire: String) throws -> String {
    try Keys.keyId(try #require(Keys.parseWire(wire)))
}

private struct World {
    let server: FakeServer
    let mac: Computer
    let stolen: Computer
    let pc: Computer
    let vault: String
    let older: String
    let real: String
    let thief: StoredKey
}

/// Alice's Mac (set up) and her stolen laptop (by her password, still in the account); Bob set up on
/// his PC, whose key changed once, the new one accepted on the Mac. His older key still counts there
/// as his (it opens what he sent before).
private func world() async throws -> World {
    let server = FakeServer()
    server.dm(DM, "alice", "bob")
    let vault = newVaultKey()
    let mac = Computer(server, "Mac")
    try await mac.signIn("alice")
    try await mac.account.setUp(vaultKey: vault, grant: nil)
    let stolen = Computer(server, "Stolen laptop")
    try await stolen.signIn("alice")
    #expect(try await stolen.account.unlock(vaultKey: vault) == .ok)
    let pc = Computer(server, "Bob's PC")
    try await pc.signIn("bob")
    try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
    try await mac.send(DM, "bob", "hi")
    try await pc.send(DM, "alice", "hi back")
    await server.settle()
    let older = try #require(server.user("bob").current)
    _ = await pc.account.prepareKeyChange()
    _ = try await pc.account.rotateKey(grant: server.approve("bob"))
    await server.settle()
    let real = try #require(server.user("bob").current)
    #expect(try await mac.account.acknowledge("bob", keyId: try idOf(real)) == true)
    await mac.idle()
    let accepted = try #require(await mac.account.ring?.contacts["bob"])
    #expect(accepted.keyId == (try idOf(real)))
    #expect(accepted.publicKey == real)
    #expect(accepted.setUp == true)
    #expect(try #require(await mac.account.local).contactKeys?["bob"]?.contains(try idOf(older)) == true)
    return World(server: server, mac: mac, stolen: stolen, pc: pc, vault: vault, older: older, real: real, thief: Rings.newStoredKey())
}

/// Bob's entry as the stolen computer writes it: the id of the key Alice accepted for him, the thief's key, signed by itself, dated now.
private func plantedEntry(_ mac: Computer, _ stolen: Computer, _ thief: StoredKey) async throws -> ContactKey {
    let accepted = try #require(await mac.account.ring?.contacts["bob"])
    let local = try #require(await stolen.account.local)
    var entry = accepted
    entry.publicKey = Keys.toWire(thief.publicKey)
    entry.seenAt = JS.isoString(ms: JS.now() + 1000)
    entry.by = local.deviceId
    entry.sig = nil
    entry.sig = try Signing.sign(try local.signingKey.signing, Rings.contactStatement("alice", "bob", entry))
    return entry
}

/// The stolen computer writes `entry` into the ring, an ordinary version by the server's rules, and
/// goes on as the thief's: it hears nothing more, so it doesn't write the version over as the app would.
private func plant(_ stolen: Computer, _ entry: ContactKey) async throws {
    stolen.goOffline()
    var ring = try #require(await stolen.account.ring)
    ring.contacts["bob"] = entry
    #expect(try await ordinaryWrite(stolen, ring) == true)
}

/// The ring of the server's latest version of Alice's keys, as `c` opens it.
private func newestRing(_ server: FakeServer, _ c: Computer) async throws -> Ring {
    let newest = try #require(server.user("alice").backups.last)
    let backupKey = try Base64.decode(try #require(await c.account.local?.backupKey))
    return try Rings.openRing(newest.data, backupKey, "alice", newest.version, try idOf(newest.publicKey))
}

/// The conversation key the thief shares with Alice's current key.
private func thiefKey(_ server: FakeServer, _ thief: StoredKey) throws -> SymmetricKey {
    let current = try #require(server.user("alice").current)
    let alice = try #require(Keys.parseWire(current))
    return try DMMessageCrypto.deriveKey(try Keys.importPrivate(thief.privateKey), try Keys.importPublic(alice), dmChannelId: DM)
}

/// What the thief reads of a message Alice sent, or nil.
private func thiefReads(_ server: FakeServer, _ thief: StoredKey, _ sent: DirectMessage) throws -> String? {
    try? DMMessageCrypto.decryptV2(sent.ciphertext, try thiefKey(server, thief), MessageContext(dmChannelId: DM, senderId: "alice"))
}

/// Whether the thief opens the latest key share Alice sent, under either id the share could name.
private func thiefOpensShare(_ server: FakeServer, _ thief: StoredKey, _ ids: [String]) throws -> Bool {
    let share = try #require(server.shares.last)
    let key = try thiefKey(server, thief)
    for id in ids where (try? Seal.open(key, share.data, Bytes.aad("flux-dm-reshare-v1", DM, "alice", id))) != nil { return true }
    return false
}

/// A message the thief seals with its key as Bob's, to Alice's current key, the server's help.
private func forgeAsBob(_ server: FakeServer, _ thief: StoredKey, _ text: String) throws -> DirectMessage {
    let id = DMMessageCrypto.newMessageId()
    let header = MessageHeader(id: id, from: try Keys.keyId(thief.publicKey), to: try idOf(try #require(server.user("alice").current)), setUp: true)
    let sealed = try DMMessageCrypto.encryptV2(text, try thiefKey(server, thief), MessageContext(dmChannelId: DM, senderId: "bob"), header)
    return try server.sendDm("bob", DM, sealed, 1, id: id)
}

/// Every entry for Bob that `c` keeps: in its own record, the ring it trusts, and the ring in use.
private func keptForBob(_ c: Computer) async throws -> [ContactKey] {
    let local = try #require(await c.account.local)
    let ring = await c.account.ring
    return [local.contacts["bob"], local.ring?.contacts["bob"], ring?.contacts["bob"]].compactMap { $0 }
}

fileprivate extension DMKeyAccount {
    /// Test only: `entry` taken into the rings this computer keeps (the one it trusts, and the one in
    /// use), as an app before the check could have left it.
    func takePlanted(_ userId: String, _ entry: ContactKey) throws {
        guard state.ring != nil, ring != nil else { throw FakeError("no ring to take it into") }
        state.ring!.contacts[userId] = entry
        ring!.contacts[userId] = entry
    }

    /// A write through the account's own path, its ring built with `entry` for `userId`.
    func writeWith(_ userId: String, _ entry: ContactKey) async throws {
        try await write({ base, _ in
            var next = base.written
            next.ring.contacts[userId] = entry
            return next
        })
    }
}

@Suite(.serialized) struct DMPlantedContactTests {
    @Suite("an entry for someone that doesn't name its own key") struct Planted {
        @Test("isn't taken from a version: the Mac seals to, keeps and re-shares to Bob's own key, and a server naming his older key changes nothing")
        func isntTakenFromAVersion() async throws {
            let w = try await world()
            let (server, mac, stolen, pc, older, real, thief) = (w.server, w.mac, w.stolen, w.pc, w.older, w.real, w.thief)
            let thiefWire = Keys.toWire(thief.publicKey)
            let thiefId = try Keys.keyId(thief.publicKey)
            try await mac.send(DM, "bob", "an earlier message")
            try await plant(stolen, try await plantedEntry(mac, stolen, thief))
            await mac.idle()
            #expect(await mac.account.alert == .tampered)
            for entry in try await keptForBob(mac) { #expect(entry.publicKey == real) }
            // The Mac wrote over that version: the account's copy on the server names Bob's own key.
            #expect(try await newestRing(server, mac).contacts["bob"]?.publicKey == real)

            // The server names Bob's older key, which the Mac still counts as his: it seals to the one accepted.
            server.user("bob").current = older
            await mac.account.clearCaches()
            let sent = try await mac.send(DM, "bob", "to Bob's own key")
            #expect(DMMessageCrypto.header(sent.ciphertext)?.to == (try idOf(real)))
            #expect(await pc.read(sent, "alice") == "to Bob's own key")
            #expect(try thiefReads(server, thief, sent) == nil)

            // Nothing of the thief's is kept as Bob's: a message it seals as his, which the server lists as
            // one of his keys, isn't shown as his.
            for entry in try await keptForBob(mac) { #expect(!(entry.opened ?? []).contains(thiefWire)) }
            let counted = try #require(await mac.account.local?.contactKeys?["bob"])
            #expect(!counted.contains(thiefId))
            server.user("bob").history[thiefWire] = FakeServer.Seen(firstSeen: "", lastSeen: "9")
            await mac.account.clearCaches()
            #expect(await mac.read(try forgeAsBob(server, thief, "the thief, as Bob"), "bob").hasPrefix("[encrypted message"))

            // Re-sharing seals the history to Bob's own key: the thief opens none of it.
            _ = try await mac.account.reshare(DM, "bob")
            #expect(try thiefOpensShare(server, thief, [try idOf(real), thiefId]) == false)
        }

        @Test("isn't taken on a new computer's first look at the account, and the version is written over")
        func isntTakenOnAFirstLook() async throws {
            let w = try await world()
            let (server, mac, stolen, vault, real, thief) = (w.server, w.mac, w.stolen, w.vault, w.real, w.thief)
            let thiefWire = Keys.toWire(thief.publicKey)
            mac.goOffline()
            try await plant(stolen, try await plantedEntry(mac, stolen, thief))
            await server.settle()
            let win = Computer(server, "Windows")
            try await win.signIn("alice")
            #expect(try await win.account.unlock(vaultKey: vault) == .ok)
            await win.idle()
            #expect(await win.account.alert == .tampered)
            for entry in try await keptForBob(win) { #expect(entry.publicKey != thiefWire) }
            #expect(try await newestRing(server, win).contacts["bob"]?.publicKey != thiefWire)
            let sent = try await win.send(DM, "bob", "from Windows")
            #expect(DMMessageCrypto.header(sent.ciphertext)?.to == (try idOf(real)))
            #expect(try thiefReads(server, thief, sent) == nil)
            for entry in try await keptForBob(win) { #expect(entry.publicKey != thiefWire) }
            // The Mac, back, writes Bob's entry back as it keeps it.
            mac.goOnline()
            try await mac.account.start()
            await mac.idle()
            #expect(try await newestRing(server, mac).contacts["bob"]?.publicKey == real)
        }

        @Test("kept before computers checked (an app without the check took it): dropped where it is used, with the alert, and nothing is sealed, kept or re-shared to it")
        func keptBeforeComputersChecked() async throws {
            let w = try await world()
            let (server, mac, stolen, pc, older, real, thief) = (w.server, w.mac, w.stolen, w.pc, w.older, w.real, w.thief)
            let thiefWire = Keys.toWire(thief.publicKey)
            let entry = try await plantedEntry(mac, stolen, thief)
            /// As an app before the check left it: the entry taken into the rings the Mac keeps.
            func keptPlanted() async throws {
                try await mac.account.takePlanted("bob", entry)
                await mac.account.dismissAlert()
            }
            func dropped() async throws {
                #expect(await mac.account.alert == .tampered)
                for e in try await keptForBob(mac) { #expect(e.publicKey != thiefWire) }
            }

            // Sending, the server naming Bob's older key: held, and nothing sealed.
            server.user("bob").current = older
            await mac.account.clearCaches()
            try await keptPlanted()
            let messages = server.messages.count
            await #expect(throws: DMKeyError.sendHeld) { try await mac.send(DM, "bob", "to the thief?") }
            #expect(server.messages.count == messages)
            try await dropped()

            // Re-sharing: refused, and nothing shared.
            server.user("bob").current = real
            await mac.account.clearCaches()
            try await keptPlanted()
            let shares = server.shares.count
            await #expect(throws: (any Error).self) { try await mac.account.reshare(DM, "bob") }
            #expect(server.shares.count == shares)
            try await dropped()

            // Reading Bob's message: it reads, and the key that opened it isn't kept on the planted entry.
            try await keptPlanted()
            #expect(await mac.read(try await pc.send(DM, "alice", "the real Bob"), "bob") == "the real Bob")
            try await dropped()

            // Kept, re-signed, taken over or written by any other path: never.
            try await keptPlanted()
            try await mac.account.remember("bob", entry)
            try await dropped()
            #expect(await mac.account.keptWire(entry, entry.keyId) != thiefWire)
            await mac.account.dismissAlert()
            var ring = try #require(await mac.account.ring)
            ring.contacts["bob"] = entry
            let taken = await mac.account.takeOverEntries(ring, try #require(await stolen.account.local).deviceId)
            #expect(taken.contacts["bob"] == nil)
            #expect(await mac.account.alert == .tampered)
            await mac.account.dismissAlert()
            let account = mac.account!
            try await account.serial { try await account.writeWith("bob", entry) }
            #expect(try await newestRing(server, mac).contacts["bob"]?.publicKey != thiefWire)
            #expect(await mac.account.alert == .tampered)
        }

        @Test("is never one an app makes: every entry Alice's computers keep, after setting up, accepting and reading, names its key")
        func isNeverOneAnAppMakes() async throws {
            let w = try await world()
            for c in [w.mac, w.stolen] {
                for entry in try await keptForBob(c) { #expect(try idOf(entry.publicKey) == entry.keyId) }
                #expect(await c.account.alert == nil)
            }
        }
    }
}
