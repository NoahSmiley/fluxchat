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
        let webKeyHash: String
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
            #expect(keys.webKeyHash == v.webKeyHash)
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
}
