import CryptoKit
import Foundation

/// The Athion password's keys and the DM vault, as the Flux app and athion.me make them
/// (docs/E2EE.md, "The password"): Argon2id over the password and the account's salt gives a
/// 32-byte master; HKDF-SHA-256 with an empty salt turns it into Flux's authKey (what Flux's server
/// passes on to Athion), athion.me's own key (of which only its SHA-256 goes to Flux, when a password
/// is set there) and the unlockKey, which opens the vault Athion keeps. CryptoKit has no Argon2id:
/// the iPhone app still needs one (see docs/E2EE.md) before it can take a password; everything
/// after the master is here, checked against the shared fixtures.
public enum Password {
    /// The least cost a client derives with, and the most (Athion's prelogin serves the cost).
    public static let floor = (m: 65536, t: 3, p: 1)
    public static let ceiling = (m: 1_048_576, t: 10, p: 4)

    public struct Kdf: Codable, Equatable, Sendable {
        public var alg: String
        public var m: Int
        public var t: Int
        public var p: Int

        /// Whether this computer would derive with it: argon2id, within the floor and the ceiling.
        public var acceptable: Bool {
            alg == "argon2id" && (floor.m...ceiling.m).contains(m) && (floor.t...ceiling.t).contains(t) && (floor.p...ceiling.p).contains(p)
        }
    }

    public struct Keys: Sendable {
        /// Flux's key, base64url, no padding: what Athion checks for Flux. It signs in to nothing on athion.me.
        public let authKey: String
        /// SHA-256 of athion.me's key, base64url: sent only when a password is set, never the key.
        public let webKeyHash: String
        public let unlockKey: SymmetricKey
    }

    /// The keys from Argon2id's 32-byte output.
    public static func keys(master: Data) -> Keys {
        let ikm = SymmetricKey(data: master)
        func derive(_ info: String) -> Data {
            HKDF<SHA256>.deriveKey(inputKeyMaterial: ikm, salt: Data(), info: Data(info.utf8), outputByteCount: 32).withUnsafeBytes { Data($0) }
        }
        let webKeyHash = Data(SHA256.hash(data: derive("athion-auth-web-v1")))
        return Keys(
            authKey: base64URL(derive("athion-auth-flux-v1")),
            webKeyHash: base64URL(webKeyHash),
            unlockKey: SymmetricKey(data: derive("athion-dm-unlock-v1"))
        )
    }

    public enum VaultError: Error { case mismatch }

    /// V, as base64url, from the vault Athion keeps ("v1." IV "." AES-256-GCM(unlockKey, V)).
    public static func openVault(_ vault: String, unlockKey: SymmetricKey) throws -> String {
        let parts = vault.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0] == "v1", let iv = fromBase64URL(String(parts[1])), let sealed = fromBase64URL(String(parts[2])),
              iv.count == 12, sealed.count == 48 else { throw VaultError.mismatch }
        do {
            let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: iv), ciphertext: sealed.prefix(32), tag: sealed.suffix(16))
            return base64URL(try AES.GCM.open(box, using: unlockKey, authenticating: Data("athion-dm-vault-v1".utf8)))
        } catch {
            throw VaultError.mismatch
        }
    }

    /// V sealed with the unlockKey, for Athion to keep.
    public static func sealVault(_ vaultKey: String, unlockKey: SymmetricKey) throws -> String {
        guard let v = fromBase64URL(vaultKey), v.count == 32 else { throw VaultError.mismatch }
        let box = try AES.GCM.seal(v, using: unlockKey, authenticating: Data("athion-dm-vault-v1".utf8))
        return "v1.\(base64URL(Data(box.nonce)))." + base64URL(box.ciphertext + box.tag)
    }

    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    static func fromBase64URL(_ text: String) -> Data? {
        var b64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        b64 += String(repeating: "=", count: (4 - b64.count % 4) % 4)
        return Data(base64Encoded: b64)
    }
}
