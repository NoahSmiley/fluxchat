import CryptoKit
import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

// src/lib/dm-keys/__tests__/review8-poc.test.ts, test for test, against the desktop's fakes ported
// (DMFakes/).
//
// Eighth review of the DM keys (2026-12-08, the password work at c4023e03). Each test states what
// the design promises (docs/E2EE.md) and FAILS while the problem is there; the failure message
// shows what went wrong. Nothing here changes the implementation.

private let DM = "dm-ab"

private func latestOf(_ server: FakeServer, _ userId: String) throws -> KeyBackup {
    let backups = server.user(userId).backups
    return try #require(backups.last)
}

/// The ring a backup version holds, for whoever has a vault key that opens its sealed backup key.
private func ringWith(_ backup: KeyBackup, _ vaultKey: String) throws -> Ring? {
    let backupKey: Data
    do {
        backupKey = try VaultSeal.open(backup.sealedKey, vaultKey, "alice")
    } catch {
        return nil
    }
    let jwk = try #require(Keys.parseWire(backup.publicKey))
    return try Rings.openRing(backup.data, backupKey, "alice", backup.version, try Keys.keyId(jwk))
}

/// What `ring`'s keys read of Bob's `message` to Alice (nil: nothing).
private func readWithRing(_ server: FakeServer, _ ring: Ring, _ message: DirectMessage) throws -> String? {
    let bobWire = try #require(server.user("bob").current)
    let bobJwk = try #require(Keys.parseWire(bobWire))
    let bob = try Keys.importPublic(bobJwk)
    for k in ring.keys {
        let key = try DMMessageCrypto.deriveKey(try Keys.importPrivate(k.privateKey), bob, dmChannelId: DM)
        if let opened = try? DMMessageCrypto.decryptV2(message.ciphertext, key, MessageContext(dmChannelId: DM, senderId: "bob")) { return opened }
    }
    return nil
}

private struct Setting {
    let server: FakeServer
    let mac: Computer
    let pc: Computer
    let V1: String
}

private func setting() async throws -> Setting {
    let server = FakeServer()
    server.dm(DM, "alice", "bob")
    let mac = Computer(server, "Mac")
    let pc = Computer(server, "Bob's PC")
    let V1 = newVaultKey()
    try await mac.signIn("alice")
    try await mac.account.setUp(vaultKey: V1, grant: nil)
    try await pc.signIn("bob")
    try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
    await server.settle()
    try await pc.send(DM, "alice", "before")
    return Setting(server: server, mac: mac, pc: pc, V1: V1)
}

@Suite("review 8 PoCs", .serialized) struct DMReview8PocTests {
    @Test("R8-1. a vault from before a removal, served again, makes the Mac seal the account's newest keys with the old vault key")
    func r8_1() async throws {
        let s = try await setting()
        let (server, mac, pc, V1) = (s.server, s.mac, s.pc, s.V1)
        // The laptop is unlocked with the password; whoever runs it (malware, a modified app) keeps V1.
        let laptop = Computer(server, "Laptop")
        try await laptop.signIn("alice")
        #expect(try await laptop.account.unlock(vaultKey: V1) == .ok)
        await server.settle()
        let keptV1 = V1

        // Alice removes it. The change makes V2 (prepareKeyChange) and puts it in the vault first.
        try await mac.signIn("alice")
        let V2 = try await mac.account.removeDevice(try #require(await laptop.account.local).deviceId, grant: server.approve("alice"))
        await server.settle()
        #expect(try ringWith(try latestOf(server, "alice"), keptV1) == nil)

        // Later Alice signs in with her password on the Mac again (the server said her session ended,
        // or any other reason). The server answers the sign-in with the vault as it was before the
        // removal: V1 sealed with her unchanged password's unlockKey (it relayed that vault itself; or
        // it put it back at Athion with vault-replace and the fluxKey it saw, as the app's own
        // "put the old vault back" step does). It opens with her password, so finishKeys (ready) takes
        // V1 from vaultKey() and calls anchor(V1).
        _ = try await mac.account.anchor(vaultKey: keptV1)
        await server.settle()

        let notice = try #require(await pc.account.notices["alice"])
        #expect(try await pc.account.acknowledge("alice", keyId: notice.contact.keyId) == true)
        let after = try await pc.send(DM, "alice", "after the laptop was removed")
        #expect(await mac.read(after, "bob") == "after the laptop was removed")

        // The removed laptop's V1, with the server's copy of the backup, opens the newest version.
        let ring = try ringWith(try latestOf(server, "alice"), keptV1)
        let theLaptopReads = try ring.flatMap { try readWithRing(server, $0, after) }
        // The design (account.ts removeDevice): "The removed computer, and anyone who had the old vault
        // key, keeps what it could read but opens nothing written after".
        let sealedWithV2 = try ringWith(try latestOf(server, "alice"), V2) != nil
        #expect(theLaptopReads == nil)
        #expect(sealedWithV2 == true)
    }

    @Test("R8-2. after a password change, whoever had the old password still reads what is sent to the account from then on")
    func r8_2() async throws {
        let s = try await setting()
        let (server, mac, pc, V1) = (s.server, s.mac, s.pc, s.V1)
        // Eve had Alice's password: a script signs in (never a computer), opens the vault (V1) and the
        // backup, and keeps the ring: the account's private keys.
        let evesRing = try ringWith(try latestOf(server, "alice"), V1)
        #expect(evesRing != nil)
        let eves = try #require(evesRing)

        // Alice changes her password in Flux: Athion drops the vault, the server ends every other
        // session (Eve's script's too), and the Mac makes a new vault key and moves the keys to it
        // (stores/crypto.ts changePassword -> finish -> vaultKey makes V2 -> anchor(V2)).
        // (Since the fix the Mac doesn't anchor there: changePassword rotates the account key, a key
        // change confirmed with the new password, sealed with a new vault key: prepareKeyChange, then
        // rotateKey with its approval. This is that step; the assertions are the review's.)
        _ = await mac.account.prepareKeyChange()
        let V2 = try await mac.account.rotateKey(grant: server.approve("alice"))
        #expect(V2.wholeMatch(of: /[A-Za-z0-9_-]{43}/) != nil)
        await server.settle()
        #expect(try ringWith(try latestOf(server, "alice"), V1) == nil)

        // Bob writes to Alice. Nothing told him her key changed: it didn't.
        // (Since the fix it did: Bob is told, and accepts the new key as after a removal, then writes.)
        let notice = try #require(await pc.account.notices["alice"])
        #expect(try await pc.account.acknowledge("alice", keyId: notice.contact.keyId) == true)
        let after = try await pc.send(DM, "alice", "after you changed your password")
        #expect(await mac.read(after, "bob") == "after you changed your password")

        // Eve has no session now, but the ring she kept and the message as the server stores it (a
        // copy of its database, a curious server) are enough.
        let eveReads = try readWithRing(server, eves, after)
        // stores/crypto.ts changePassword: "V goes with the old password: whoever had it opens nothing
        // written from now on".
        #expect(eveReads == nil)
    }
}
