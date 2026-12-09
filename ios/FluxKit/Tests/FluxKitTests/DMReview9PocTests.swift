import CryptoKit
import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

// src/lib/dm-keys/__tests__/review9-poc.test.ts, test for test, against the desktop's fakes ported
// (DMFakes/).
//
// Ninth review of the DM keys (2026-12-08, the password work at edc3aac2). Each test states what
// the design promises (docs/E2EE.md) and FAILS while the problem is there; the failure message
// shows what went wrong. Nothing here changes the implementation.

private let DM = "dm-ab"

private func latestOf(_ server: FakeServer, _ userId: String) throws -> KeyBackup {
    let backups = server.user(userId).backups
    return try #require(backups.last)
}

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

@Suite("review 9 PoCs", .serialized) struct DMReview9PocTests {
    @Test("R9-1. the server answers sealedWith() with an old version and anchor() with the latest: a computer that joined later seals with the removed laptop's vault key")
    func r9_1() async throws {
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
        // The laptop is unlocked with the password; whoever runs it keeps V1.
        let laptop = Computer(server, "Laptop")
        try await laptop.signIn("alice")
        #expect(try await laptop.account.unlock(vaultKey: V1) == .ok)
        await server.settle()
        let oldVersion = try latestOf(server, "alice")
        // The Mac removes it: a new account key and vault key V2.
        try await mac.signIn("alice")
        let V2 = try await mac.account.removeDevice(try #require(await laptop.account.local).deviceId, grant: server.approve("alice"))
        await server.settle()
        let removedAt = try latestOf(server, "alice").version
        let notice = try #require(await pc.account.notices["alice"])
        #expect(try await pc.account.acknowledge("alice", keyId: notice.contact.keyId) == true)
        // Later Alice adds her Desk, with the password (V2).
        // (The desktop swaps the account's `api` below, after this; the phone's account holds its
        // session for good, so the Desk signs in with one whose two routes answer otherwise only while
        // `inside` is set: between the desktop's `inside.api = { ...real, ... }` and `inside.api = real`.)
        let inside = Locked(false)
        let firstLatest = Locked(true)
        server.wrapAPI = { _, real in
            PatchedAPI(real, getKeyBackup: { version in
                var first = false
                if version == nil, inside.read({ $0 }) {
                    firstLatest.write { was in
                        first = was
                        was = false
                    }
                }
                if first { return oldVersion }
                return try await real.getKeyBackup(version: version)
            }, listKeyBackups: {
                let versions = try await real.listKeyBackups()
                return inside.read { $0 } ? versions.filter { $0.version >= removedAt } : versions
            })
        }
        let desk = Computer(server, "Desk")
        try await desk.signIn("alice")
        server.wrapAPI = nil
        #expect(try await desk.account.unlock(vaultKey: V2) == .ok)
        await server.settle()

        // The server, with the laptop's holder, turns on the Desk: the vault it hands over is the old
        // one (V1, sealed with Alice's unchanged password); the first latest version it answers is the
        // old one, sealed with V1; after that the real one; and it lists no version from before the
        // removal (it keeps eight anyway).
        inside.write { $0 = true }
        // stores/crypto.ts finishKeys, ready: "if (v && (await a.sealedWith(v))) { await a.anchor(v); ... }"
        let passes = try await desk.account.sealedWith(V1)
        if passes { _ = try await desk.account.anchor(vaultKey: V1) }
        inside.write { $0 = false }
        await server.settle()

        let after = try await pc.send(DM, "alice", "after the laptop was removed")
        let ring = try ringWith(try latestOf(server, "alice"), V1)
        let theLaptopReads = try ring.flatMap { try readWithRing(server, $0, after) }
        // Round 9: "A computer with the keys only seals with a V that opens the latest version".
        #expect(passes == false)
        #expect(theLaptopReads == nil)
    }
}
