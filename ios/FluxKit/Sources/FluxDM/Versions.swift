import CryptoKit
import Foundation

// Who wrote a backup version (src/lib/dm-keys/versions.ts; docs/E2EE.md, "Trusting a version"),
// the backup key sealed with the vault key (vault-key.ts), the codes people compare (codes.ts) and
// what a re-share may hold (shares.ts).

struct VersionContent {
    var userId: String
    var version: Int
    var writer: String
    var publicKey: String
    var sealedKey: String
    var deviceKeys: [String: String]
    var data: String
}

enum Versions {
    static let label = "flux-dm-version-v1"

    /// What is signed: the fields as a JSON array, the sealed backup keys sorted by computer.
    static func signed(_ v: VersionContent) -> Data {
        let deviceKeys = v.deviceKeys.sorted { JS.less($0.key, $1.key) }.map { JSText.array([.string($0.key), .string($0.value)]) }
        return JSText.array([.string(label), .string(v.userId), .int(v.version), .string(v.writer), .string(v.publicKey),
                             .string(v.sealedKey), .array(deviceKeys), .string(v.data)]).utf8
    }

    /// The key a version's backup key makes for writing the next version: HKDF-SHA-256 over the
    /// backup key, salt "flux-dm-write-v1", info the user id. The server keeps only its SHA-256.
    static func writeKey(_ backupKey: Data, _ userId: String) -> Data {
        HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: backupKey), salt: Data("flux-dm-write-v1".utf8),
                               info: Data(userId.utf8), outputByteCount: 32).bytes
    }

    /// The proof for the version it replaces, the verifier for itself.
    static func writeFields(_ backupKey: Data, replacing: Data?, _ userId: String) -> (writeVerifier: String, writeProof: String?) {
        let verifier = Base64.encode(Bytes.sha256(writeKey(backupKey, userId)))
        return (verifier, replacing.map { Base64.encode(writeKey($0, userId)) })
    }

    static func sign(_ v: VersionContent, _ key: P256.Signing.PrivateKey) throws -> String {
        try Signing.sign(key, signed(v))
    }

    static func verify(_ v: VersionContent, _ signature: String, _ key: JWK) -> Bool {
        Signing.verify(key, signature, signed(v))
    }
}

enum VaultSeal {
    static let prefix = "vault1."
    static let label = "flux-dm-vault-backup-v1"

    /// Whether `sealedKey` is a vault seal (not a 0.7 recovery key's).
    static func isVaultSeal(_ sealedKey: String) -> Bool {
        sealedKey.utf8.starts(with: prefix.utf8)
    }

    private static let vaultKeyPattern = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{43}\\z")

    static func wrappingKey(_ vaultKey: String, _ userId: String) throws -> SymmetricKey {
        guard DMMessageCrypto.matches(vaultKeyPattern, vaultKey), let bytes = try? Base64.fromURL(vaultKey), bytes.count == 32 else {
            throw DMKeyError.vaultKeyMismatch
        }
        return Seal.hkdfKey(bytes, salt: label, info: Data(userId.utf8))
    }

    /// "vault1." + base64(IV || AES-GCM(key from V, backup key)).
    static func seal(_ backupKey: Data, _ vaultKey: String, _ userId: String) throws -> String {
        prefix + (try Seal.seal(try wrappingKey(vaultKey, userId), backupKey, Bytes.aad(label, userId)))
    }

    static func open(_ sealedKey: String, _ vaultKey: String, _ userId: String) throws -> Data {
        guard isVaultSeal(sealedKey) else { throw DMKeyError.vaultKeyMismatch }
        do {
            let body = String(decoding: Array(sealedKey.utf8).dropFirst(prefix.utf8.count), as: UTF8.self)
            return try Seal.open(try wrappingKey(vaultKey, userId), body, Bytes.aad(label, userId))
        } catch {
            throw DMKeyError.vaultKeyMismatch
        }
    }

    static func opens(_ sealedKey: String, _ vaultKey: String, _ userId: String) -> Bool {
        (try? open(sealedKey, vaultKey, userId)) != nil
    }
}

public enum SafetyCodes {
    /// `groups` groups of five digits from `input`: group i is the first 5 bytes of
    /// SHA-256(input || i), big-endian, mod 100000, zero-padded; joined by spaces.
    public static func digitGroups(_ input: Data, _ groups: Int) -> String {
        (0..<groups).map { i in
            let digest = Bytes.sha256(input, Data([UInt8(i)]))
            let value = digest.prefix(5).reduce(UInt64(0)) { $0 * 256 + UInt64($1) }
            return String(format: "%05llu", value % 100_000)
        }.joined(separator: " ")
    }

    /// The safety code of a conversation: the same on both sides, from both people's ids and
    /// current keys (uncompressed points), ordered by user id.
    public static func code(_ a: (userId: String, key: Data), _ b: (userId: String, key: Data)) -> String {
        let (first, second) = JS.less(a.userId, b.userId) ? (a, b) : (b, a)
        var input = Data("flux-dm-safety-v1".utf8) + Data([0])
        input += Data(first.userId.utf8) + Data([0]) + first.key
        input += Data(second.userId.utf8) + Data([0]) + second.key
        return digitGroups(Bytes.sha256(input), 6)
    }
}

enum Shares {
    /// Conversation keys one share may carry.
    static let maxSharedKeys = 256
    /// Shares read per conversation, the newest (the server keeps 16 per sender).
    static let maxShares = 16
    /// The longest share this app makes, sealed and in base64.
    static let maxShareLength = 20 * 1024
    static let label = "flux-dm-reshare-v1"

    /// The keys in an opened share, or nil when it isn't a share this app takes.
    static func sharedKeys(_ plain: Data) -> [String]? {
        // TextDecoder with fatal: malformed UTF-8 is no share, one leading BOM is dropped (and a
        // second is JSON.parse's to refuse).
        let body = plain.starts(with: [0xEF, 0xBB, 0xBF]) ? Data(plain.dropFirst(3)) : plain
        guard let text = String(validating: body, as: UTF8.self),
              case .object(let members)? = try? JSJSON.parse(text),
              case .array(let keys)? = members.first(where: { same($0.0, "keys") })?.1 else { return nil }
        guard keys.count <= maxSharedKeys else { return nil }
        var out: [String] = []
        for key in keys {
            guard case .string(let s) = key, Rings.isConversationKey(s) else { return nil }
            out.append(s)
        }
        return out
    }
}
