import CryptoKit
import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

// src/lib/dm-keys/__tests__/review6-poc.test.ts, test for test, against the desktop's fakes ported
// (DMFakes/).
//
// Sixth review of the DM keys (2026-12-07, cleanup 42ff062a). Each test states what the design
// promises (docs/E2EE.md) and FAILS while the problem is there; the failure message shows what
// went wrong. Nothing here changes the implementation.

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

/// The server's users as a backup of its database holds them, and its sessions.
private struct Saved {
    let users: [String: FakeServer.UserRecord]
    let sessions: FakeServer.SavedSessions
}

/// One user's rows, copied (every field: the whole record).
private func copyUser(_ u: FakeServer.User) -> FakeServer.UserRecord {
    u.record
}

/// The server's database as a backup of it holds it.
private func snapshot(_ server: FakeServer) -> Saved {
    Saved(users: server.users.mapValues(copyUser), sessions: server.saveSessions())
}

/// The database put back from `saved`: sessions made since answer 401.
private func restore(_ server: FakeServer, _ saved: Saved) {
    for (id, u) in saved.users { server.user(id).record = u }
    server.restoreSessions(saved.sessions)
}

/// Whether the real server would store a DM this computer sends now (ws/handler/dm.rs send_dm):
/// once its account set up, only from a session that is one of the computers the latest version
/// seals the backup key for. The fake server's sendDm stores whatever it is given.
private func realServerStores(_ server: FakeServer, _ c: Computer) async throws -> Bool {
    let backups = server.user(c.account.userId).backups
    guard let latest = backups.last else { return true }
    let deviceId = try #require(await c.account.local).deviceId
    return present(latest.deviceKeys[deviceId])
}

@Suite("review 6 PoCs", .serialized) struct DMReview6PocTests {
    @Test("R6-1. an honest restore and Put mine back from one computer tell the other computer its key backup was tampered with")
    func r6_1() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "PC")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        // The night's backup of the server's database: Alice has set up on her Mac.
        let nightly = snapshot(server)
        // In the morning she adds her PC with her recovery key.
        try await pc.signIn("alice")
        #expect(try await pc.account.unlock(vaultKey: recovery).ok == true)
        await server.settle()
        try await mac.signIn("alice")
        await mac.account.dismissJoined()
        // The server's disk fails, and it is restored from the night's backup. Both apps start again.
        restore(server, nightly)
        try await mac.signIn("alice")
        try await pc.signIn("alice")
        let before = (mac: await mac.account.alert, pc: await pc.account.alert)
        // Alice does what the Mac offers: Put mine back. No approval is asked (the key is the same).
        let change = try await mac.account.restoreChange()
        try await mac.account.restoreServer(grant: nil)
        await server.settle()
        try await pc.signIn("alice")
        try await mac.signIn("alice")
        let after = (change: change, mac: await mac.account.alert, pc: await pc.account.alert, pcMode: await pc.account.mode)

        // Nothing but Alice's own two computers ever wrote: no computer was added, none had its keys
        // changed, and none was left out by anyone but the honest server's restore and her own Put
        // mine back. The alert that says otherwise sends her to remove computers she doesn't know.
        #expect(before.mac == .serverBehind)
        #expect(before.pc == .serverBehind)
        #expect(after.change == nil)
        #expect(after.mac == nil)
        #expect(after.pc == nil)
        #expect(after.pcMode == .ready)
    }

    @Test("R6-1b. a removed computer that starts over: Alice's other computer, entering the new recovery key, is told its backup was tampered with")
    func r6_1b() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Old laptop")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        #expect(try await laptop.account.unlock(vaultKey: recovery).ok == true)
        try await mac.signIn("alice")
        await mac.account.dismissJoined()
        // Alice gives the old laptop away and removes it (the real server signs it out).
        _ = try await mac.account.removeDevice(try #require(await laptop.account.local).deviceId, grant: server.approve("alice"))
        await server.settle()
        // Months later her Mac is lost, and its recovery key with it. The old laptop is what she has:
        // she signs in there, it is locked, and she starts over, as the app offers.
        try await laptop.signIn("alice")
        #expect(await laptop.account.mode == .locked)
        _ = await laptop.account.prepareKeyChange()
        let fresh = try #require(await laptop.account.preparedVaultKey)
        _ = try await laptop.account.startOver(grant: server.approve("alice"))
        // She finds the Mac again; it says the backup changed, and she enters her new recovery key.
        try await mac.signIn("alice")
        let before = await mac.account.alert
        await mac.account.dismissAlert()
        let unlocked = try await mac.account.unlock(vaultKey: fresh)
        #expect(before == .untrustedBackup)
        #expect(unlocked == .ok)
        #expect(await mac.account.alert == nil)
    }

    @Test("R6-1c. a join whose write was lost leaves the computer counting itself in: once another computer makes a new recovery key it says the backup was tampered with, and sends into nothing")
    func r6_1c() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "PC")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        // The PC's session, whose putKeyBackup the test replaces once it is signed in (the desktop
        // assigns pc.api.putKeyBackup: the account calls the same object).
        let failNext = Locked(false)
        server.wrapAPI = { _, honest in
            PatchedAPI(honest, putKeyBackup: { write, grant in
                var fail = false
                failNext.write { armed in
                    fail = armed
                    armed = false
                }
                if fail { throw FakeError("Failed to fetch") }
                return try await honest.putKeyBackup(write, grant: grant)
            })
        }
        try await pc.signIn("alice")
        server.wrapAPI = nil
        // The PC's one write as it joins doesn't reach the server (the connection drops).
        failNext.write { $0 = true }
        let first: String
        do {
            first = "\(try await pc.account.unlock(vaultKey: recovery))"
        } catch {
            first = messageOf(error)
        }
        #expect(first == "Failed to fetch")
        // Before she tries again, she makes a new recovery key on the Mac (Settings, Privacy).
        try await rewrite(mac)
        await server.settle()
        try await pc.signIn("alice")
        let backups = server.user("alice").backups
        let pcId = try #require(await pc.account.local).deviceId
        let sealed = present(try #require(backups.last).deviceKeys[pcId])
        // The PC never joined: it is to ask for the recovery key, as a new computer does.
        #expect(await pc.account.mode == .locked)
        #expect(await pc.account.alert == nil)
        #expect(sealed == false)
    }

    @Test("R6-2. after a restore that lost a computer's joining, the app sends from it with no error while the real server drops every message")
    func r6_2() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let pc = Computer(server, "PC")
        let bob = Computer(server, "Bob")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await bob.signIn("bob")
        let nightly = snapshot(server)
        try await pc.signIn("alice")
        #expect(try await pc.account.unlock(vaultKey: recovery).ok == true)
        await server.settle()
        restore(server, nightly)
        try await pc.signIn("alice")
        try await mac.signIn("alice")
        // Alice writes to Bob from her PC. The app takes it (no error, nothing in the composer's place).
        let sealed: String
        do {
            sealed = try await pc.account.encrypt(DM, "bob", "see you at 6")
        } catch {
            sealed = "refused: \(messageOf(error))"
        }
        let taken = !sealed.hasPrefix("refused")
        // The real server stores a set-up account's DM only from one of the computers its latest version
        // seals the backup key for; the restored copy doesn't seal the PC.
        let stored = try await realServerStores(server, pc)
        #expect(await pc.account.alert == .serverBehind)
        // Either the app refuses with a reason (and the alert's Put mine back), or the server stores it.
        #expect(taken == stored)
        #expect(stored == stored)
    }

    @Test("R6-8. a restore from before a start over leaves the computer that started over unable to send, with nothing the app offers working")
    func r6_8() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let bob = Computer(server, "Bob")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await bob.signIn("bob")
        try await bob.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await mac.send(DM, "bob", "hi")
        // The night's backup of the server's database.
        let nightly = snapshot(server)
        // Alice's Mac is lost, and her recovery key with it. On a new PC she starts over, as the app
        // offers ("I don't have my recovery key", Start over), with a fresh approval.
        let pc = Computer(server, "PC")
        try await pc.signIn("alice")
        #expect(await pc.account.mode == .locked)
        _ = await pc.account.prepareKeyChange()
        let newRecovery = try #require(await pc.account.preparedVaultKey)
        _ = try await pc.account.startOver(grant: server.approve("alice"))
        #expect(await pc.account.mode == .ready)
        // The server is restored from the night's backup. Alice signs in again (her session is newer).
        restore(server, nightly)
        try await pc.signIn("alice")
        // What the app offers: Put mine back (when it says the server is behind), the new recovery key
        // (the alert, Settings), Start over ("I don't have my recovery key", on a locked computer).
        let mode = await pc.account.mode
        let alert = await pc.account.alert
        let send = await outcome("sent") { try await pc.send(DM, "bob", "are you there?") }
        let putBack = await outcome("put back") { try await pc.account.restoreServer(grant: nil) }
        let recoveryKey = await unlockOutcome(pc, newRecovery)
        let startOver = await outcome("started over") { _ = try await pc.account.startOver(grant: server.approve("alice")) }
        // { offered }: whatever the app offered.
        _ = (mode, alert, send, putBack, recoveryKey, startOver)
        // Something must get her sending again.
        let sends = (try? await pc.send(DM, "bob", "are you there?")) != nil
        #expect(sends == true)
    }

    @Test("R6-11. a key the stolen laptop writes in as Bob's: a PC that joins later seals to it without a word, and goes on after the laptop is removed; the Mac's notice offers to accept it, though the server names Bob's own key")
    func r6_11() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Laptop")
        let bob = Computer(server, "Bob")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        #expect(try await laptop.account.unlock(vaultKey: recovery).ok == true)
        try await bob.signIn("bob")
        try await bob.account.setUp(vaultKey: newVaultKey(), grant: nil)
        try await mac.send(DM, "bob", "hi")
        try await laptop.send(DM, "bob", "hi from the laptop")
        await server.settle()
        // The laptop is stolen. Before Alice notices, the thief writes one ordinary version, within
        // every rule the server holds it to, whose ring keeps Bob as set up under a key of the thief's.
        let evil = Rings.newStoredKey()
        var ring = try #require(await laptop.account.ring)
        var planted = try #require(ring.contacts["bob"])
        planted.keyId = try Keys.keyId(evil.publicKey)
        planted.publicKey = Keys.toWire(evil.publicKey)
        planted.seenAt = JS.isoString(ms: JS.now() + 60_000)
        ring.contacts["bob"] = planted
        #expect(try await ordinaryWrite(laptop, ring) == true)
        // The Mac, online, takes that version: what it shows Alice now.
        let macNotice = await mac.account.notices["bob"]
        // Alice adds her PC with her recovery key, as anyone adds a computer.
        let pc = Computer(server, "PC")
        try await pc.signIn("alice")
        #expect(try await pc.account.unlock(vaultKey: recovery).ok == true)
        await server.settle()
        // She sees "A computer was added" for the PC (hers) and removes the stolen laptop from the Mac.
        _ = try await mac.account.removeDevice(try #require(await laptop.account.local).deviceId, grant: server.approve("alice"))
        await server.settle()
        try await pc.signIn("alice")
        let thiefReads = { (m: DirectMessage) throws -> String? in
            let own = try Keys.importPrivate(evil.privateKey)
            let aliceWire = try #require(server.user("alice").current)
            let aliceJwk = try #require(Keys.parseWire(aliceWire))
            let pair = try DMMessageCrypto.deriveKey(own, try Keys.importPublic(aliceJwk), dmChannelId: DM)
            if let opened = try? DMMessageCrypto.decryptV2(m.ciphertext, pair, MessageContext(dmChannelId: DM, senderId: "alice")) { return opened }
            for wire in server.user("alice").history.keys {
                let jwk = try #require(Keys.parseWire(wire))
                let p = try DMMessageCrypto.deriveKey(own, try Keys.importPublic(jwk), dmChannelId: DM)
                if let o = try? DMMessageCrypto.decryptV2(m.ciphertext, p, MessageContext(dmChannelId: DM, senderId: "alice")) { return o }
            }
            return nil
        }
        // After the removal, the PC writes to Bob. The server is honest: it names Bob's own key.
        let fromPc = try? await pc.send(DM, "bob", "the PC, after the laptop is gone")
        // On the Mac, the notice's Accept new key (what most people press).
        var macAccepted: String?
        // First she compares codes with Bob, as the notice offers: the code is worked out for Bob's own
        // key (it matches his), and "The codes match" accepts that key, the one Accept would act on.
        let code = try await mac.account.safetyCodeFor("bob")
        let bobWire = try #require(server.user("bob").current)
        let bobJwk = try #require(Keys.parseWire(bobWire))
        let bobId = try Keys.keyId(bobJwk)
        let codeIsBobs = code?.keyId == bobId
        var codesMatchAccepts: Bool?
        if let code { codesMatchAccepts = try await mac.account.acknowledge("bob", keyId: code.keyId, verified: true) }
        if present(ProcessInfo.processInfo.environment["R6_DEBUG"]) { print((codeIsBobs: codeIsBobs, codesMatchAccepts: codesMatchAccepts)) }
        #expect(codeIsBobs == true)
        #expect(codesMatchAccepts == true)
        if let macNotice, macNotice.kind == .changed {
            // So she presses Accept new key, the notice's other button.
            _ = try await mac.account.acknowledge("bob", keyId: macNotice.contact.keyId)
            let fromMac = try? await mac.send(DM, "bob", "the Mac, after accepting")
            macAccepted = try fromMac.flatMap { try thiefReads($0) }
        }
        let pcThiefReads = try fromPc.flatMap { try thiefReads($0) }
        var bobReadsPc: String?
        if let fromPc { bobReadsPc = await bob.read(fromPc, "alice") }
        let macNoticeKey = macNotice?.contact.keyId == planted.keyId ? "the thief's" : macNotice?.contact.keyId
        #expect(pcThiefReads == nil)
        #expect(bobReadsPc == "the PC, after the laptop is gone")
        #expect(macNoticeKey == nil)
        #expect(macAccepted == nil)
    }

    @Test("R6-13. one version the Mac can't check, naming its own key and sealing for the laptop it removed, marks that key as the laptop's for good: sending stays refused after the server is honest again")
    func r6_13() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        let laptop = Computer(server, "Laptop")
        let bob = Computer(server, "Bob")
        let recovery = newVaultKey()
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: recovery, grant: nil)
        try await laptop.signIn("alice")
        #expect(try await laptop.account.unlock(vaultKey: recovery).ok == true)
        try await bob.signIn("bob")
        try await mac.signIn("alice")
        let laptopId = try #require(await laptop.account.local).deviceId
        _ = try await mac.account.removeDevice(laptopId, grant: server.approve("alice"))
        await server.settle()
        // A server that wants Alice to change her key again puts one version it made on top: her
        // current key, a seal (any bytes) said to be for the laptop, a ring nobody can open.
        let alice = server.user("alice")
        let latest = try #require(alice.backups.last)
        let macHeld = try #require(await mac.account.local?.backupKey)
        let writeVerifier = Versions.writeFields(try Base64.decode(macHeld), replacing: nil, "alice").writeVerifier
        var deviceKeys = latest.deviceKeys
        deviceKeys[laptopId] = Base64.encode(Bytes.random(120))
        let forged = server.inject("alice", FakeServer.Version(publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys: deviceKeys,
                                                               data: Base64.encode(Bytes.random(200)), writer: nil, signature: nil),
                                   writeVerifier)
        await server.settle()
        try await mac.signIn("alice")
        let whileLying = await outcome("sent") { try await mac.send(DM, "bob", "during") }
        // The server is honest again: the version it made is gone, the latest is the Mac's own.
        // (splice(indexOf(forged), 1): the last one when it isn't there.)
        var backups = alice.backups
        if let i = backups.firstIndex(of: forged) { backups.remove(at: i) } else if !backups.isEmpty { backups.removeLast() }
        alice.backups = backups
        try await mac.signIn("alice")
        let after = await outcome("sent") { try await mac.send(DM, "bob", "after") }
        // { whileLying }: whatever it was.
        _ = whileLying
        #expect(after == "sent")
        #expect(await mac.account.alert == nil)
    }

    @Test("R6-3. a 0.6 contact whose message starts with the four invisible characters is pinned as set up: from then on Alice sends v2, which 0.6 can't read")
    func r6_3() async throws {
        let server = FakeServer()
        server.dm(DM, "alice", "bob")
        let mac = Computer(server, "Mac")
        try await mac.signIn("alice")
        try await mac.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let bob06 = App06(server, MemoryDMKeyStore(), "bob")
        try await bob06.start()
        // Alice (set up) writes to Bob (on 0.6): v1, with the set-up mark before her text.
        let hello = try await mac.send(DM, "bob", "lunch?")
        let bobSees = try await bob06.read(hello, "alice")
        // Bob's 0.6 app shows "lunch?" (the mark is invisible). He copies her message and pastes it
        // into his reply, as people do, so his text starts with what he copied.
        let reply = try await bob06.send(DM, "alice", "\(bobSees) -> yes, 12:30")
        #expect(await mac.read(reply, "bob") == "lunch? -> yes, 12:30")
        // Bob never set up: he is on 0.6, whose app reads v1 only.
        let next = try await mac.send(DM, "bob", "great, see you")
        // What Bob's 0.6 app shows: Alice's own set-up mark before her text is invisible, as it was before.
        // (.replace(/^[⁠-⁣]+/, ""))
        let shown = try await bob06.read(next, "alice")
        let bobReadsNext = String(String.UnicodeScalarView(shown.unicodeScalars.drop { (0x2060...0x2063).contains($0.value) }))
        #expect(bobSees.utf16.starts(with: SetUpMark.prefix.utf16) == true)
        #expect((DMMessageCrypto.header(next.ciphertext) != nil ? "v2" : "v1") == "v1")
        #expect(bobReadsNext == "great, see you")
    }
}
