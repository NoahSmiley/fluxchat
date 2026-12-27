import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

/// The vault's epoch (docs/E2EE.md, "A password changed or reset") through the keys model with a
/// set-up account on the fake server: a newer epoch asks for the new password once, a stale answer
/// doesn't hide it, and none of it forgets a cost pin (review P5).
@Suite(.serialized) struct DMVaultEpochTests {
    /// Athion's password routes as far as the vault's status goes.
    final class Athion: PasswordAPI, @unchecked Sendable {
        private let lock = NSLock()
        private var current = 1
        var epoch: Int {
            get { lock.withLock { current } }
            set { lock.withLock { current = newValue } }
        }

        struct Unanswered: Error {}
        func passwordPrelogin(_ login: String) async throws -> Prelogin { throw Unanswered() }
        func passwordConfirm(authKey: String, binding: KeyChange?) async throws -> PasswordConfirmed { throw Unanswered() }
        func passwordVault(authKey: String, dmVault: String, epoch: Int) async throws -> Int { throw Unanswered() }
        func passwordVaultReplace(authKey: String, dmVault: String, current: String) async throws -> Int { throw Unanswered() }
        func passwordVaultStatus() async throws -> VaultStatus { VaultStatus(epoch: epoch, vault: true) }
        func passwordChange(oldAuthKey: String, salt: String, kdf: Password.Kdf, authKey: String) async throws -> Int { throw Unanswered() }
    }

    @Test("a newer vault epoch asks for the new password once, a stale answer doesn't hide it, and no cost pin is forgotten")
    @MainActor
    func aNewerEpoch() async throws {
        let server = FakeServer()
        let athion = Athion()
        let memory = DMPinAndReaderTests.Memory()
        memory.pinKdf(.user("alice"), Password.issued)
        memory.pinKdf(.login("alice@example.com"), Password.issued)
        let api = server.apiFor("alice")
        let model = DMKeysModel(user: User(id: "alice", username: "alice", email: "alice@example.com"), api: athion, memory: memory) { changed in
            DMKeyAccount(userId: "alice", api: api, store: MemoryDMKeyStore(),
                         device: { DeviceInfo(name: "iPhone", platform: "iOS", fingerprint: nil) }, changed: changed)
        }
        try await model.account.start()
        try await model.account.setUp(vaultKey: newVaultKey(), grant: nil)
        await model.sync()
        #expect(model.mode == .ready)
        memory.sawVaultEpoch("alice", 1)

        await model.checkVault()
        #expect(!model.passwordChanged && !model.resetAsk)

        // Reset by email, or changed elsewhere: the epoch moved on.
        athion.epoch = 2
        await model.checkVault()
        #expect(model.passwordChanged && model.resetAsk)
        #expect(memory.pinnedKdf(.user("alice")) == Password.issued)
        #expect(memory.pinnedKdf(.login("alice@example.com")) == Password.issued)

        // Put off: asked once for that epoch, the notice stays.
        model.resetAsk = false
        await model.checkVault()
        #expect(model.passwordChanged && !model.resetAsk)

        // A stale answer from the server doesn't hide it.
        athion.epoch = 1
        await model.checkVault()
        #expect(model.passwordChanged)

        // Moved on again: asked again.
        athion.epoch = 3
        await model.checkVault()
        #expect(model.resetAsk)
        // The epoch this phone saw the password at never goes back.
        memory.sawVaultEpoch("alice", 0)
        #expect(memory.vaultEpochSeen("alice") == 1)
        model.end()
    }
}
