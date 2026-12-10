import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

/// The notification extension's copy of the record (`LocalAccount.forReading`, review P3), read by
/// the extension's read-only account (`startOffline`) against the fake server: it opens a message
/// from someone it never fetched before, and writes nothing, to its store or the server.
@Suite(.serialized) struct DMReaderCopyTests {
    @Test("the copy for reading opens a message from someone never fetched, and writes nothing anywhere")
    func theCopyReadsAndWritesNothing() async throws {
        let server = FakeServer()
        server.dm("dm-ab", "alice", "bob")
        let phone = Computer(server, "iPhone")
        try await phone.signIn("alice")
        try await phone.account.setUp(vaultKey: newVaultKey(), grant: nil)
        let bob = Computer(server, "Bob's PC")
        try await bob.signIn("bob")
        try await bob.account.setUp(vaultKey: newVaultKey(), grant: nil)
        await server.settle()
        let message = try await bob.send("dm-ab", "alice", "a secret for alice")
        await server.settle()

        // What the app's store keeps for the extension, and what the server holds now.
        let whole = try #require(await phone.account.local)
        // As if the app hadn't met Bob yet when it wrote the copy: the reader fetches him itself.
        var copy = whole.forReading()
        copy.contacts["bob"] = nil
        copy.ring?.contacts["bob"] = nil
        copy.contactKeys?["bob"] = nil
        let store = MemoryDMKeyStore()
        try store.save(copy)
        let versions = server.user("alice").backups.count
        server.calls = []

        let reader = DMKeyAccount(userId: "alice", api: server.apiFor("alice"), store: store,
                                  device: { DeviceInfo(name: "iPhone", platform: "iOS", fingerprint: nil) }, readOnly: true)
        await reader.startOffline()
        #expect(await reader.mode == .ready)
        #expect(await reader.decrypt("dm-ab", "bob", SealedMessage(message)) == "a secret for alice")

        // Nothing written: its store holds the copy as given, and the server took no write of it.
        #expect(try store.load("alice") == copy)
        #expect(server.user("alice").backups.count == versions)
        let writes = server.calls.filter { call in
            ["putKeyBackup", "touchDevice", "setPublicKey", "shareKeys"].contains { call.hasSuffix(":" + $0) }
        }
        #expect(writes.isEmpty, "the reader wrote: \(writes)")
        // And it can't: it signs nothing and starts from nothing of the server's.
        #expect(throws: (any Error).self) { _ = try copy.signingKey.signing }
        await #expect(throws: (any Error).self) { try await reader.start() }
    }
}
