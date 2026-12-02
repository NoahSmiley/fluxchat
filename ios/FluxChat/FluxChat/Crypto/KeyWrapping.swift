import CryptoKit
import Foundation

/// A server's group key travels wrapped for each member: AES-256-GCM under a key derived with
/// HKDF-SHA256 from the ECDH secret (salt "flux-server-key-wrap", info "flux-wrap"), encoded as
/// base64(nonce[12] || wrapped key || tag[16]) like the web client's `wrapKey("raw", ...)`.
enum KeyWrapping {
    static func wrapGroupKey(
        _ groupKey: SymmetricKey,
        recipientPublic: P256.KeyAgreement.PublicKey,
        myPrivate: P256.KeyAgreement.PrivateKey
    ) throws -> String {
        let rawKey = groupKey.withUnsafeBytes { Data($0) }
        let wrappingKey = try wrappingKey(myPrivate: myPrivate, theirPublic: recipientPublic)
        guard let combined = try AES.GCM.seal(rawKey, using: wrappingKey).combined else {
            throw CryptoError.sealingFailed
        }
        return combined.base64EncodedString()
    }

    static func unwrapGroupKey(
        _ wrapped: String,
        senderPublic: P256.KeyAgreement.PublicKey,
        myPrivate: P256.KeyAgreement.PrivateKey
    ) throws -> SymmetricKey {
        guard let data = Data(base64Encoded: wrapped) else { throw CryptoError.invalidCiphertext }
        let wrappingKey = try wrappingKey(myPrivate: myPrivate, theirPublic: senderPublic)
        return SymmetricKey(data: try AES.GCM.open(try AES.GCM.SealedBox(combined: data), using: wrappingKey))
    }

    private static func wrappingKey(
        myPrivate: P256.KeyAgreement.PrivateKey,
        theirPublic: P256.KeyAgreement.PublicKey
    ) throws -> SymmetricKey {
        try myPrivate.sharedSecretFromKeyAgreement(with: theirPublic).hkdfDerivedSymmetricKey(
            using: SHA256.self,
            salt: Data("flux-server-key-wrap".utf8),
            sharedInfo: Data("flux-wrap".utf8),
            outputByteCount: 32
        )
    }
}
