import CryptoKit
import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

// src/lib/dm-keys/__tests__/planted-key.test.ts, test for test, against the desktop's fakes ported
// (DMFakes/).
//
// A key pair a stolen computer writes into the account's ring while it is still in the account,
// never the account's current key (docs/E2EE.md, "Sending"): every computer that takes it in marks
// it replaced as of the version it came in with, so nothing sealed with it and dated after opens as
// the account's (a note, the account's own message in a DM, a contact's message to it), after the
// thief's removal or before. It came in through a walk, or through Put mine back from a server's
// copy the thief wrote it into. And nothing honest is hidden by that: keys that come into a ring
// without sending (a computer's 0.6 key when it joins, an old computer's key brought back after a
// start over, an earlier account key seen only after it was replaced) sealed only what is dated
// before.

private let NOTES = "dm-aa"
private let DM = "dm-ab"

private struct World {
    let server: FakeServer
    let mac: Computer
    let stolen: Computer
    let bob: Computer
    let vault: String
}

/// Alice's Mac (set up) and her stolen laptop (by her password, still in the account), Bob set up on his PC.
private func world() async throws -> World {
    let server = FakeServer()
    server.dm(NOTES, "alice", "alice")
    server.dm(DM, "alice", "bob")
    let vault = newVaultKey()
    let mac = Computer(server, "Mac")
    try await mac.signIn("alice")
    try await mac.account.setUp(vaultKey: vault, grant: nil)
    let stolen = Computer(server, "Stolen laptop")
    try await stolen.signIn("alice")
    #expect(try await stolen.account.unlock(vaultKey: vault) == .ok)
    let bob = Computer(server, "Bob's PC")
    try await bob.signIn("bob")
    try await bob.account.setUp(vaultKey: newVaultKey(), grant: nil)
    await server.settle()
    return World(server: server, mac: mac, stolen: stolen, bob: bob, vault: vault)
}

/// The stolen computer writes `key` into the ring, an ordinary version by the server's rules (listing
/// only `devices`, when given): when the server took it.
private func plant(_ server: FakeServer, _ stolen: Computer, _ key: StoredKey, _ devices: ((String) -> Bool)? = nil) async throws -> String {
    var ring = try #require(await stolen.account.ring)
    if let devices { ring.devices = ring.devices.filter { devices($0.id) } }
    ring.keys = ring.keys + [key]
    #expect(try await ordinaryWrite(stolen, ring) == true)
    await server.settle()
    let deviceId = try #require(await stolen.account.local).deviceId
    let own = server.user("alice").backups.filter { $0.writer == deviceId }
    return try #require(own.last).createdAt
}

/// What whoever holds `key` makes with the server's help, dated now: a note of Alice's, her own
/// message to Bob, and Bob's message to her, each sealed with it.
private func forgeries(_ server: FakeServer, _ key: StoredKey) throws -> [DirectMessage] {
    let id = try Rings.storedKeyId(key)
    let own = try Keys.importPrivate(key.privateKey)
    let bobWire = try #require(server.user("bob").current)
    let bobJwk = try #require(Keys.parseWire(bobWire))
    let bobId = try Keys.keyId(bobJwk)
    var out: [DirectMessage] = []
    func forge(_ dm: String, _ senderId: String, _ theirs: JWK, _ from: String, _ to: String, _ text: String) throws {
        let messageId = DMMessageCrypto.newMessageId()
        let pair = try DMMessageCrypto.deriveKey(own, try Keys.importPublic(theirs), dmChannelId: dm)
        let sealed = try DMMessageCrypto.encryptV2(text, pair, MessageContext(dmChannelId: dm, senderId: senderId),
                                                   MessageHeader(id: messageId, from: from, to: to, setUp: true))
        out.append(server.forgeDm(senderId, dm, sealed, messageId))
    }
    try forge(NOTES, "alice", key.publicKey, id, id, "forged note")
    try forge(DM, "alice", bobJwk, id, bobId, "forged as Alice's")
    try forge(DM, "bob", bobJwk, bobId, id, "forged as Bob's")
    return out
}

/// What Alice's computer `c` shows for each: her notes, or her DM with Bob (read all at once, as
/// Promise.all reads them).
private func shown(_ c: Computer, _ messages: [DirectMessage]) async -> [String] {
    await withTaskGroup(of: (Int, String).self) { group in
        for (i, m) in messages.enumerated() {
            group.addTask { (i, await c.read(m, m.dmChannelId == NOTES ? "alice" : "bob")) }
        }
        var out = [String](repeating: "", count: messages.count)
        for await (i, text) in group { out[i] = text }
        return out
    }
}

/// The server's users as a database backup holds them.
private struct Saved {
    let users: [String: FakeServer.UserRecord]
    let sessions: FakeServer.SavedSessions
}

private func backUp(_ server: FakeServer) -> Saved {
    Saved(users: server.users.mapValues(\.record), sessions: server.saveSessions())
}

/// The server's database restored from `saved`.
private func restore(_ server: FakeServer, _ saved: Saved) {
    for (id, u) in saved.users { server.user(id).record = u }
    server.restoreSessions(saved.sessions)
}

private let replacedThrice = [DMText.afterReplaced, DMText.afterReplaced, DMText.afterReplaced]

@Suite(.serialized) struct DMPlantedKeyTests {
    @Suite("a key pair a stolen computer plants in the ring") struct Planted {
        @Test("opens nothing dated after it came in, before and after the thief's removal, on every computer that took it in")
        func opensNothingDatedAfterItCameIn() async throws {
            let w = try await world()
            let (server, mac, stolen) = (w.server, w.mac, w.stolen)
            let before = try await mac.send(NOTES, "alice", "an honest note")
            let toBob = try await mac.send(DM, "bob", "an honest message")
            let evil = Rings.newStoredKey()
            let evilId = try Rings.storedKeyId(evil)
            let plantedAt = try await plant(server, stolen, evil)
            // The Mac took it in, marked replaced as of the version it came with.
            #expect(try await mac.account.ring!.keys.map(Rings.storedKeyId).contains(evilId))
            #expect(await mac.account.local!.replacedKeys?[evilId] == plantedAt)

            // While the thief is still in the account, and after its removal.
            #expect(await shown(mac, try forgeries(server, evil)) == replacedThrice)
            _ = await mac.account.prepareKeyChange()
            let vault = try await mac.account.removeDevice(await stolen.account.local!.deviceId, grant: server.approve("alice"))
            await server.settle()
            let late = try forgeries(server, evil)
            #expect(await shown(mac, late) == replacedThrice)

            // A computer joining since marks it as of the version it joins from.
            let pc = Computer(server, "PC")
            try await pc.signIn("alice")
            #expect(try await pc.account.unlock(vaultKey: vault) == .ok)
            await server.settle()
            #expect(await shown(pc, try forgeries(server, evil)) == replacedThrice)

            // Honest ones read everywhere.
            for c in [mac, pc] {
                #expect(await c.read(before, "alice") == "an honest note")
                #expect(await c.read(toBob, "bob") == "an honest message")
            }
        }

        @Test("opens nothing dated after it came in from a server's copy the thief wrote it into, through Put mine back")
        func opensNothingFromAServersCopyThroughPutMineBack() async throws {
            let w = try await world()
            let (server, mac, stolen, vault) = (w.server, w.mac, w.stolen, w.vault)
            let saved = backUp(server)
            // A computer joins (a version past the backup), then the server's database goes back to it.
            let pc = Computer(server, "PC")
            try await pc.signIn("alice")
            #expect(try await pc.account.unlock(vaultKey: vault) == .ok)
            await server.settle()
            restore(server, saved)
            // The thief, a member of that copy, writes the key into it (with the copy's computers, the PC
            // not among them); the Mac finds the server behind.
            let evil = Rings.newStoredKey()
            let sealed = try #require(server.user("alice").backups.last).deviceKeys
            let plantedAt = try await plant(server, stolen, evil) { present(sealed[$0]) }
            try await mac.account.start()
            await server.settle()
            #expect(await mac.account.serverBehind == true)
            try await mac.account.restoreServer(grant: nil)
            await server.settle()
            #expect(await mac.account.serverBehind == false)
            #expect(await mac.account.local!.replacedKeys?[try Rings.storedKeyId(evil)] == plantedAt)
            #expect(await shown(mac, try forgeries(server, evil)) == replacedThrice)
        }
    }

    @Suite("keys that come into a ring without sending hide nothing honest") struct WithoutSending {
        @Test("an old computer's key brought back after a start over: earlier messages read on a computer that never held it")
        func anOldComputersKeyBroughtBackAfterAStartOver() async throws {
            let server = FakeServer()
            server.dm(NOTES, "alice", "alice")
            server.dm(DM, "alice", "bob")
            let mac = Computer(server, "Mac")
            try await mac.signIn("alice")
            try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
            let bob = Computer(server, "Bob's PC")
            try await bob.signIn("bob")
            try await bob.account.setUp(vaultKey: newVaultKey(), grant: nil)
            await server.settle()
            let old = try #require(await mac.account.ring).current
            let note = try await mac.send(NOTES, "alice", "kept on the Mac")
            let toBob = try await mac.send(DM, "bob", "from the Mac")
            let fromBob = try await bob.send(DM, "alice", "to the Mac")
            // A reset by email no computer moved: a new computer starts over; another joins it.
            let pc = Computer(server, "PC")
            try await pc.signIn("alice")
            _ = await pc.account.prepareKeyChange()
            let vault = try await pc.account.startOver(grant: server.approve("alice"))
            await server.settle()
            let laptop = Computer(server, "Laptop")
            try await laptop.signIn("alice")
            #expect(try await laptop.account.unlock(vaultKey: vault) == .ok)
            await server.settle()
            #expect(await laptop.read(note, "alice") == DMText.keyUnavailable)
            // The Mac, signed in again with the password, brings its key in: it was never current for the
            // laptop, which marks it replaced as of that version; what it sealed is dated before.
            try await mac.signIn("alice")
            #expect(try await mac.account.unlock(vaultKey: vault) == .ok)
            await server.settle()
            try await laptop.account.start()
            try await pc.account.start()
            await server.settle()
            #expect(present(await laptop.account.local!.replacedKeys?[old]))
            for c in [laptop, pc, mac] {
                #expect(await c.read(note, "alice") == "kept on the Mac")
                #expect(await c.read(toBob, "bob") == "from the Mac")
                #expect(await c.read(fromBob, "bob") == "to the Mac")
            }
        }

        @Test("an earlier account key seen only after it was replaced (the versions it sent in pruned): what it sealed reads")
        func anEarlierAccountKeySeenOnlyAfterItWasReplaced() async throws {
            let server = FakeServer()
            server.dm(NOTES, "alice", "alice")
            server.dm(DM, "alice", "bob")
            let vault = newVaultKey()
            let mac = Computer(server, "Mac")
            try await mac.signIn("alice")
            try await mac.account.setUp(vaultKey: vault, grant: nil)
            let laptop = Computer(server, "Laptop")
            try await laptop.signIn("alice")
            #expect(try await laptop.account.unlock(vaultKey: vault) == .ok)
            let bob = Computer(server, "Bob's PC")
            try await bob.signIn("bob")
            try await bob.account.setUp(vaultKey: newVaultKey(), grant: nil)
            await server.settle()
            // The laptop sleeps through two rotations; the Mac writes with the key between.
            laptop.goOffline()
            _ = await mac.account.prepareKeyChange()
            _ = try await mac.account.rotateKey(grant: server.approve("alice"))
            await server.settle()
            let between = try #require(await mac.account.ring).current
            await bob.account.theirKeyChanged("alice")
            _ = try await bob.account.acknowledge("alice", keyId: between)
            let note = try await mac.send(NOTES, "alice", "with the key between")
            let toBob = try await mac.send(DM, "bob", "to Bob with the key between")
            let fromBob = try await bob.send(DM, "alice", "from Bob to the key between")
            _ = await mac.account.prepareKeyChange()
            _ = try await mac.account.rotateKey(grant: server.approve("alice"))
            await server.settle()
            // Every version that sent with it is gone (as the server prunes): the laptop meets it only in a
            // version that has moved on, where it comes in without sending.
            let user = server.user("alice")
            let sentWith = try user.backups.map { try Keys.keyId(try #require(Keys.parseWire($0.publicKey))) == between }
            user.backups = user.backups.enumerated().filter { !sentWith[$0.offset] }.map(\.element)
            laptop.goOnline()
            try await laptop.account.start()
            await server.settle()
            #expect(await laptop.account.ring!.current == mac.account.ring!.current)
            #expect(present(await laptop.account.local!.replacedKeys?[between]))
            #expect(await laptop.read(note, "alice") == "with the key between")
            #expect(await laptop.read(toBob, "bob") == "to Bob with the key between")
            #expect(await laptop.read(fromBob, "bob") == "from Bob to the key between")
        }

        @Test("a computer's 0.6 key when it joins: what it and a 0.6 contact sealed with it reads")
        func aComputers06KeyWhenItJoins() async throws {
            let server = FakeServer()
            server.dm(DM, "alice", "bob")
            let mac = Computer(server, "Alice's Mac")
            let win = Computer(server, "Alice's PC")
            let pc = Computer(server, "Bob's PC")
            let aliceMac = App06(server, mac.idb, "alice")
            let aliceWin = App06(server, win.idb, "alice")
            let bob06 = App06(server, pc.idb, "bob")
            try await aliceMac.start()
            try await aliceWin.start()
            // Bob's 0.6 app fetches Windows' key, and keeps it until it restarts.
            try await bob06.start()
            let fromWin = try await aliceWin.send(DM, "bob", "hi from Windows")
            let toWin = try await bob06.send(DM, "alice", "to Windows")
            // Alice updates: the Mac sets up; Windows joins with her password, bringing its 0.6 key in.
            let vault = newVaultKey()
            try await mac.signIn("alice")
            try await mac.account.setUp(vaultKey: vault, grant: nil)
            try await win.signIn("alice")
            #expect(try await win.account.unlock(vaultKey: vault) == .ok)
            await server.settle()
            try await mac.account.start()
            await server.settle()
            let winKey = try #require(await win.account.local?.installKey)
            #expect(present(await mac.account.local!.replacedKeys?[try Rings.storedKeyId(winKey)]))
            // Bob, still on 0.6, seals to that key after it came in: someone not set up, shown as before.
            let afterJoin = try await bob06.send(DM, "alice", "still to Windows' key")
            for c in [mac, win] {
                #expect(await c.read(fromWin, "bob") == "hi from Windows")
                #expect(await c.read(toWin, "bob") == "to Windows")
                #expect(await c.read(afterJoin, "bob") == "still to Windows' key")
            }
        }
    }
}
