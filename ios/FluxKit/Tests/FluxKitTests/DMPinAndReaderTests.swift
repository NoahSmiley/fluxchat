import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

/// The Argon2 cost pin (review P5) and the extension's copy for reading (P3): what the phone keeps
/// besides the keys, held to the rules the app's stores keep (ios/Shared/DMKeychain.swift keeps
/// them in the Keychain; the rules are here).
@Suite("The cost pin and the copy for reading")
struct DMPinAndReaderTests {
    /// A server that answers nothing but the password's prelogin.
    final class Server: DMKeysAPI, PasswordAPI, @unchecked Sendable {
        let kdf: Password.Kdf
        init(kdf: Password.Kdf) { self.kdf = kdf }

        struct Unanswered: Error {}
        func setPublicKey(_ publicKey: String) async throws { throw Unanswered() }
        func getPublicKey(_ userId: String) async throws -> String? { throw Unanswered() }
        func getPublicKeys(_ userId: String) async throws -> PublicKeyHistory { throw Unanswered() }
        func getKeyBackup(version: Int?) async throws -> KeyBackup? { throw Unanswered() }
        func listKeyBackups() async throws -> [KeyBackupVersion] { throw Unanswered() }
        func putKeyBackup(_ write: KeyBackupWrite, grant: String?) async throws -> KeyBackupWritten { throw Unanswered() }
        func touchDevice(_ deviceId: String, claim: DeviceClaim?) async throws { throw Unanswered() }
        func listDevices() async throws -> [DeviceSeen] { throw Unanswered() }
        func sessionHash() async throws -> String { throw Unanswered() }
        func shareKeys(_ dmChannelId: String, data: String) async throws { throw Unanswered() }
        func getKeyShares(_ dmChannelId: String) async throws -> [KeyShare] { throw Unanswered() }

        func passwordPrelogin(_ login: String) async throws -> Prelogin {
            Prelogin(salt: Base64.encode(Data(repeating: 7, count: 16)), kdf: kdf)
        }
        func passwordConfirm(authKey: String, binding: KeyChange?) async throws -> PasswordConfirmed { throw Unanswered() }
        func passwordVault(authKey: String, dmVault: String, epoch: Int) async throws -> Int { throw Unanswered() }
        func passwordVaultReplace(authKey: String, dmVault: String, current: String) async throws -> Int { throw Unanswered() }
        func passwordVaultStatus() async throws -> VaultStatus { throw Unanswered() }
        func passwordChange(oldAuthKey: String, salt: String, kdf: Password.Kdf, authKey: String) async throws -> Int { throw Unanswered() }
    }

    /// PhonePasswordMemory's rules, in memory.
    final class Memory: PasswordMemory, @unchecked Sendable {
        var pins: [String: Password.Kdf] = [:]
        var epochs: [String: Int] = [:]
        func vaultEpochSeen(_ userId: String) -> Int { epochs[userId] ?? 0 }
        func sawVaultEpoch(_ userId: String, _ epoch: Int) { epochs[userId] = max(epochs[userId] ?? 0, epoch) }
        func pinnedKdf(_ owner: Password.PinOwner) -> Password.Kdf? { pins[owner.key] }
        func pinKdf(_ owner: Password.PinOwner, _ kdf: Password.Kdf) {
            pins[owner.key] = Password.raisedPin(pins[owner.key], kdf)
        }
    }

    static let weaker = Password.Kdf(alg: "argon2id", m: 65536, t: 3, p: 1)

    @MainActor
    static func model(email: String, kdf: Password.Kdf, memory: Memory) -> DMKeysModel {
        let server = Server(kdf: kdf)
        let user = User(id: "user-1", username: "tim", email: email)
        return DMKeysModel(user: user, api: server, memory: memory) { changed in
            DMKeyAccount(userId: user.id, api: server, store: MemoryDMKeyStore(), device: { DeviceInfo(name: "iPhone", platform: "iOS", fingerprint: nil) },
                         changed: changed)
        }
    }

    @Test("a cost below the account's pin is refused, whatever email the server names")
    @MainActor
    func theAccountsPinHoldsWhateverEmail() async throws {
        let memory = Memory()
        memory.pinKdf(.user("user-1"), Password.issued)
        // The server says the account is someone else's email now: no pin for that login.
        let model = Self.model(email: "not-tim@example.com", kdf: Self.weaker, memory: memory)
        await #expect(throws: Password.WeakKdf.self) { _ = try await model.passwordKeys("a password") }
    }

    @Test("a login's pin holds before the account is known, and the account's after")
    @MainActor
    func bothPinsCount() async throws {
        let memory = Memory()
        memory.pinKdf(.login("  Tim@Example.com\u{FEFF}"), Password.issued)
        let model = Self.model(email: "tim@example.com", kdf: Self.weaker, memory: memory)
        await #expect(throws: Password.WeakKdf.self) { _ = try await model.passwordKeys("a password") }
        // Athion took a cost: the account and each of its logins (its email, its username) are pinned to it.
        model.pin(Password.issued)
        #expect(memory.pinnedKdf(.user("user-1")) == Password.issued)
        #expect(memory.pinnedKdf(.login("tim@example.com")) == Password.issued)
        #expect(memory.pinnedKdf(.login("tim")) == Password.issued)
    }

    @Test("a pin on the account's username holds too")
    @MainActor
    func theUsernamesPinHolds() async throws {
        let memory = Memory()
        memory.pinKdf(.login("TIM"), Password.issued)
        let model = Self.model(email: "someone-else@example.com", kdf: Self.weaker, memory: memory)
        await #expect(throws: Password.WeakKdf.self) { _ = try await model.passwordKeys("a password") }
    }

    @Test("a pin only goes up, and never past what this app issues")
    func pinsOnlyRise() {
        let high = Password.Kdf(alg: "argon2id", m: 1_048_576, t: 10, p: 4)
        #expect(Password.raisedPin(nil, high) == Password.issued)
        #expect(Password.raisedPin(Password.issued, Self.weaker) == Password.issued)
        #expect(Password.raisedPin(Self.weaker, Password.issued) == Password.issued)
        // Higher in one part, lower in another: each part takes the higher.
        let pinned = Password.Kdf(alg: "argon2id", m: 65536, t: 3, p: 1)
        #expect(Password.raisedPin(pinned, Password.Kdf(alg: "argon2id", m: 131072, t: 2, p: 1)) == Password.issued)
        #expect(Password.below(Self.weaker, Password.issued))
        #expect(!Password.below(Password.issued, Password.issued))
        #expect(Password.stronger(Self.weaker, Password.Kdf(alg: "argon2id", m: 65536, t: 4, p: 1)) == Password.Kdf(alg: "argon2id", m: 65536, t: 4, p: 1))
    }

    @Test("a login is keyed as JavaScript trims and lowercases it")
    func loginsAsTheDesktopKeysThem() {
        #expect(Password.loginKey(" \u{FEFF}Tim@Example.COM\u{3000}") == "tim@example.com")
        // U+0085 isn't JavaScript white space: it stays.
        #expect(Password.loginKey("\u{0085}tim") == "\u{0085}tim")
        #expect(Password.PinOwner.user("u").key != Password.PinOwner.login("u").key)
    }

    @Test("the copy for reading has no device or signing key, backup key or seals")
    func theCopyForReadingKeepsNoSecretOfThePhones() throws {
        var whole = LocalAccount.fresh("user-1")
        whole.backupKey = Base64.encode(Data(repeating: 1, count: 32))
        whole.sealedKey = "sealed"
        whole.versionData = "data"
        whole.previousBackupKeys = [Base64.encode(Data(repeating: 2, count: 32))]
        whole.retiredSeals = ["seal"]
        whole.contacts = ["bob": ContactKey(keyId: "k", publicKey: "p", setUp: true, seenAt: "2026-12-06T12:00:00.000Z")]
        whole.conversationKeys = ["dm": ["key"]]
        let copy = whole.forReading()
        #expect(copy.deviceKey.privateKey.isEmpty && copy.signingKey.privateKey.isEmpty)
        #expect(copy.deviceKey.publicKey == whole.deviceKey.publicKey)
        #expect(copy.backupKey == nil && copy.sealedKey == nil && copy.versionData == nil)
        #expect(copy.previousBackupKeys == nil && copy.retiredSeals == nil)
        #expect(throws: (any Error).self) { _ = try copy.signingKey.signing }
        #expect(throws: (any Error).self) { _ = try copy.deviceKey.agreement }
        // What opens messages stays.
        #expect(copy.contacts == whole.contacts && copy.conversationKeys == whole.conversationKeys)
        // No ring here: nothing to read with but the phone's own keys.
        #expect(copy.reading == nil)
        let text = try #require(String(data: try JSONEncoder().encode(copy), encoding: .utf8))
        #expect(!text.contains(whole.signingKey.privateKey) && !text.contains(whole.deviceKey.privateKey) && !text.contains(whole.backupKey!))
    }

    @Test("a reader never starts from the server")
    func readersOnlyRead() async throws {
        let store = MemoryDMKeyStore()
        var copy = LocalAccount.fresh("user-1").forReading()
        copy.reading = true
        try store.save(copy)
        let reader = DMKeyAccount(userId: "user-1", api: Server(kdf: Password.issued), store: store,
                                  device: { DeviceInfo(name: "iPhone", platform: "iOS", fingerprint: nil) }, readOnly: true)
        await #expect(throws: (any Error).self) { try await reader.start() }
    }
}
