import CryptoKit
import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

// src/lib/dm-keys/__tests__/review7-poc.test.ts, test for test, against the desktop's fakes ported
// (DMFakes/).
//
// Seventh review of the DM keys (2026-12-08, the password work at 7fbc1227). Each test states what
// the design promises (docs/E2EE.md) and FAILS while the problem is there; the failure message
// shows what went wrong. Nothing here changes the implementation.

private let DM = "dm-ab"

/// What someone holding the vault key V reads of `message` with the backup `latest` alone.
private func readWithVaultKey(_ server: FakeServer, _ latest: KeyBackup, _ vaultKey: String, _ message: DirectMessage) throws -> String? {
    let backupKey: Data
    do {
        backupKey = try VaultSeal.open(latest.sealedKey, vaultKey, "alice")
    } catch {
        return nil
    }
    let latestJwk = try #require(Keys.parseWire(latest.publicKey))
    let current = try Keys.keyId(latestJwk)
    let ring = try Rings.openRing(latest.data, backupKey, "alice", latest.version, current)
    for k in ring.keys {
        if try Keys.keyId(k.publicKey) != current { continue }
        let bobWire = try #require(server.user("bob").current)
        let bob = try #require(Keys.parseWire(bobWire))
        let key = try DMMessageCrypto.deriveKey(try Keys.importPrivate(k.privateKey), try Keys.importPublic(bob), dmChannelId: DM)
        return try? DMMessageCrypto.decryptV2(message.ciphertext, key, MessageContext(dmChannelId: DM, senderId: "bob"))
    }
    return nil
}

@Suite("review 7 PoCs", .serialized) struct DMReview7PocTests {
    @Test("R7-1. a password once known opens what is sent after the password is changed and the computer it joined is removed")
    func r7_1() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "Bob's PC")
        // Alice sets up: V is the vault key her Athion vault holds, sealed with her password's unlockKey.
        let V = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: V, grant: nil)
        try await pc.signIn("bob")
        try await pc.account.setUp(vaultKey: newVaultKey(), grant: nil)
        await server.settle()
        try await pc.send(DM, "alice", "before")

        // Eve learns Alice's password (a reused one, a look over her shoulder). She signs in twice:
        // with the Flux app on her own laptop, which unlocks with the vault's V and joins the account,
        // and with a script that only asks for a session (POST /auth/password/login, which also
        // answers the vault, so she has V too) and never says it is a computer.
        let evesLaptop = Computer(server, "Eve's laptop")
        try await evesLaptop.signIn("alice")
        #expect(try await evesLaptop.account.unlock(vaultKey: V) == .ok)
        await server.settle()
        let evesScript = server.apiFor("alice")
        let evesV = V

        // Alice sees "A computer was added", changes her Athion password (Settings: the vault is
        // resealed with the new unlockKey, V itself is kept: src/stores/crypto.ts changePassword), and
        // removes Eve's laptop, confirmed with her new password. confirmChange passes the vault's V
        // (changeKeys -> vaultKey -> openVault), so that is what removeDevice seals the new backup key
        // with: the same V.
        let laptopId = try #require(await evesLaptop.account.local).deviceId
        try await mac.signIn("alice")
        _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice"))
        await server.settle()
        #expect(await evesLaptop.account.mode == .locked)

        // Bob accepts Alice's new key and writes to her.
        let notice = try #require(await pc.account.notices["alice"])
        #expect(try await pc.account.acknowledge("alice", keyId: notice.contact.keyId) == true)
        let after = try await pc.send(DM, "alice", "after you changed your password and removed that laptop")
        #expect(await mac.read(after, "bob") == "after you changed your password and removed that laptop")

        // Eve's script session was never a computer, so the removal didn't sign it out, and nothing
        // in Settings shows it. The new backup key is sealed with the V she kept.
        let backup = try #require(try await evesScript.getKeyBackup(version: nil))
        let throughHerSession = try readWithVaultKey(server, backup, evesV, after)
        // A curious server, or a copy of its database, does the same with nothing from Alice's side.
        let users = server.user("alice").backups
        let fromTheDatabase = try readWithVaultKey(server, try #require(users.last), evesV, after)

        // The design: "The removed one keeps what it could read and opens nothing written after", and
        // a changed password is the way a person takes back an account whose password got out.
        #expect(throughHerSession == nil)
        #expect(fromTheDatabase == nil)
    }
}
