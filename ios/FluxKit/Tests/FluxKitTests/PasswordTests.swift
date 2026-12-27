import CryptoKit
import Foundation
import Testing
@testable import FluxProtocol

/// The password's keys and the vault against the fixtures the Flux app's tests and athion.me's
/// share (src/lib/password/__tests__/vectors.json, and a vault the web app sealed).
@Suite struct PasswordTests {
    static let folder = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "Fixtures/password")

    struct Vector: Decodable {
        let password: String
        let salt: String
        let kdf: Password.Kdf
        let master: String
        let fluxKey: String
        let unlockKey: String
    }

    struct VaultFixture: Decodable {
        let unlockKey: String
        let vaultKey: String
        let dmVault: String
    }

    @Test func keysFromTheMasterAreTheSharedVectors() throws {
        let vectors = try JSONDecoder().decode([Vector].self, from: Data(contentsOf: Self.folder.appending(path: "vectors.json")))
        #expect(vectors.count >= 3)
        for v in vectors {
            let keys = Password.keys(master: try #require(Password.fromBase64URL(v.master)))
            #expect(keys.authKey == v.fluxKey)
            #expect(keys.unlockKey.withUnsafeBytes { Password.base64URL(Data($0)) } == v.unlockKey)
        }
        // The floor: the issued cost passes, a cheap one doesn't.
        #expect(vectors.filter { $0.kdf.m == 131072 }.allSatisfy { $0.kdf.acceptable })
        #expect(!(vectors.first { $0.kdf.m == 8192 }?.kdf.acceptable ?? true))
    }

    @Test func opensTheVaultTheWebAppSealed() throws {
        let f = try JSONDecoder().decode(VaultFixture.self, from: Data(contentsOf: Self.folder.appending(path: "vault.json")))
        let key = SymmetricKey(data: try #require(Password.fromBase64URL(f.unlockKey)))
        #expect(try Password.openVault(f.dmVault, unlockKey: key) == f.vaultKey)
        #expect(throws: Password.VaultError.self) { try Password.openVault(f.dmVault, unlockKey: SymmetricKey(size: .bits256)) }
        let again = try Password.sealVault(f.vaultKey, unlockKey: key)
        #expect(again != f.dmVault)
        #expect(try Password.openVault(again, unlockKey: key) == f.vaultKey)
    }

    // MARK: Argon2id

    /// The shared vectors from the password itself, through the vendored Argon2id: the cheap one,
    /// and the floor's and the issued cost's (128 MiB each, a few seconds in all), which the checked
    /// way derives too.
    @Test func everySharedVectorDerivesFromThePassword() throws {
        let vectors = try JSONDecoder().decode([Vector].self, from: Data(contentsOf: Self.folder.appending(path: "vectors.json")))
        #expect(vectors.contains { $0.kdf == Password.issued })
        for v in vectors {
            let master = try Password.argon2Master(password: v.password, salt: try #require(Password.fromBase64URL(v.salt)), kdf: v.kdf)
            #expect(Password.base64URL(master) == v.master, "\(v.password) at \(v.kdf)")
            let fromMaster = Password.keys(master: master)
            #expect(fromMaster.authKey == v.fluxKey)
            #expect(fromMaster.unlockKey.withUnsafeBytes { Password.base64URL(Data($0)) } == v.unlockKey)
            if v.kdf.acceptable {
                let keys = try Password.derive(password: v.password, salt: v.salt, kdf: v.kdf)
                #expect(keys.authKey == v.fluxKey)
                #expect(keys.unlockKey.withUnsafeBytes { Password.base64URL(Data($0)) } == v.unlockKey)
            }
        }
    }

    struct NFKCVectors: Decodable {
        struct Vector: Decodable {
            let password: String
            let normalized: String
            let salt: String
            let kdf: Password.Kdf
            let master: String
            let fluxKey: String
            let unlockKey: String
        }

        let note: String
        let vectors: [Vector]
    }

    /// Passwords NFKC changes, and costs of several lanes (computed one after another here), as the
    /// desktop's own derive.ts made them (ios/scripts/password-vectors.mjs).
    @Test func theDesktopsNFKCAndLanesAreTheSame() throws {
        let file = try JSONDecoder().decode(NFKCVectors.self, from: Data(contentsOf: Self.folder.appending(path: "nfkc.json")))
        #expect(file.vectors.contains { $0.password != $0.normalized })
        #expect(file.vectors.contains { $0.kdf.p > 1 })
        for v in file.vectors {
            #expect(v.password.precomposedStringWithCompatibilityMapping == v.normalized)
            let master = try Password.argon2Master(password: v.password, salt: try #require(Password.fromBase64URL(v.salt)), kdf: v.kdf)
            #expect(Password.base64URL(master) == v.master, "\(v.password) at \(v.kdf)")
            let keys = Password.keys(master: master)
            #expect(keys.authKey == v.fluxKey)
            #expect(keys.unlockKey.withUnsafeBytes { Password.base64URL(Data($0)) } == v.unlockKey)
        }
        // A ligature and fullwidth letters are the plain letters: the same master either way.
        let salt = Data(0..<16)
        let ligature = try Password.argon2Master(password: "Ｏﬃce", salt: salt, kdf: Self.cheap)
        #expect(ligature == (try Password.argon2Master(password: "Office", salt: salt, kdf: Self.cheap)))
    }

    static let cheap = Password.Kdf(alg: "argon2id", m: 8192, t: 1, p: 1)

    /// derive.test.ts's refusals: a cost below the floor or above the ceiling, another algorithm,
    /// none at all, and a salt that isn't 22 base64url characters. Each is refused before Argon2 runs.
    @Test func aWeakCostOrABadSaltIsRefused() throws {
        let issued = Password.issued
        #expect(issued == Password.Kdf(alg: "argon2id", m: 131072, t: 3, p: 1) && issued.acceptable)
        func with(_ change: (inout Password.Kdf) -> Void) -> Password.Kdf {
            var kdf = issued
            change(&kdf)
            return kdf
        }
        let weak: [Password.Kdf?] = [
            with { $0.m = 8192 }, with { $0.m = 65535 }, with { $0.t = 2 }, with { $0.p = 0 }, with { $0.m = 4_194_304 },
            with { $0.m = 1_048_577 }, with { $0.t = 11 }, with { $0.p = 5 }, with { $0.alg = "argon2i" }, with { $0.alg = "Argon2id" }, nil,
        ]
        let salt = Password.newSalt()
        for kdf in weak {
            #expect(throws: Password.WeakKdf.self, "\(String(describing: kdf))") {
                try Password.derive(password: "a long enough password", salt: salt, kdf: kdf)
            }
        }
        let badSalts = ["", "AAECAwQFBgcICQoLDA0O", "AAECAwQFBgcICQoLDA0ODw==", "AAECAwQFBgcICQoLDA0OD+", "AAECAwQFBgcICQoLDA0OD/",
                        "AAECAwQFBgcICQoLDA0ODwA", "AAECAwQFBgcICQoLDA0OD=", "AAECAwQFBgcICQoLDA0OD\n", "ÀAECAwQFBgcICQoLDA0OD"]
        for bad in badSalts {
            #expect(throws: Password.WeakKdf.self, "\(bad)") { try Password.derive(password: "a long enough password", salt: bad, kdf: issued) }
        }
        // Bits past the 16th byte are dropped, as atob drops them.
        #expect(try Password.saltBytes("AAECAwQFBgcICQoLDA0ODx") == Data(0..<16))
        #expect(Password.WeakKdf().localizedDescription == "The server asked for a password check this app doesn't do. Try again later.")
        // What Argon2 itself refuses is an error, not a key.
        #expect(throws: Password.Argon2Failed.self) { try Password.argon2Master(password: "x", salt: Data(count: 4), kdf: Self.cheap) }
        #expect(throws: Password.Argon2Failed.self) {
            try Password.argon2Master(password: "x", salt: Data(count: 16), kdf: Password.Kdf(alg: "argon2id", m: -1, t: 1, p: 1))
        }
    }

    @Test func newSaltsAndVaultKeysAreRandomAndTheRightSize() throws {
        let salts = Set((0..<8).map { _ in Password.newSalt() })
        #expect(salts.count == 8)
        for salt in salts {
            #expect(salt.count == 22)
            #expect(try Password.saltBytes(salt).count == 16)
        }
        let v = Password.newVaultKey()
        #expect(v.count == 43 && v != Password.newVaultKey())
        #expect(Password.fromBase64URL(v)?.count == 32)
        let key = SymmetricKey(size: .bits256)
        let sealed = try Password.sealVault(v, unlockKey: key)
        #expect(sealed.wholeMatch(of: /v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{64}/) != nil)
        #expect(try Password.openVault(sealed, unlockKey: key) == v)
        #expect(Password.VaultError.mismatch.localizedDescription == "That password doesn't open your messages")
    }
}
