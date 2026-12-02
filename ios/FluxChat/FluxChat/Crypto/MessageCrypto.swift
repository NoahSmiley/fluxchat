import CryptoKit
import Foundation

/// DM encryption, byte-compatible with the web client (src/lib/crypto.ts). Ciphertexts are
/// base64(nonce[12] || ciphertext || tag[16]), which is exactly AES.GCM.SealedBox.combined.
enum MessageCrypto {
    /// HKDF-SHA256 over the ECDH shared secret, salted with the DM channel id, info "flux-dm".
    /// CryptoKit's shared secret is the same x-coordinate Web Crypto's deriveBits returns.
    static func dmKey(
        myPrivate: P256.KeyAgreement.PrivateKey,
        theirPublic: P256.KeyAgreement.PublicKey,
        dmChannelId: String
    ) throws -> SymmetricKey {
        try myPrivate.sharedSecretFromKeyAgreement(with: theirPublic).hkdfDerivedSymmetricKey(
            using: SHA256.self,
            salt: Data(dmChannelId.utf8),
            sharedInfo: Data("flux-dm".utf8),
            outputByteCount: 32
        )
    }

    static func encrypt(_ plaintext: String, key: SymmetricKey) throws -> String {
        guard let combined = try AES.GCM.seal(Data(plaintext.utf8), using: key).combined else {
            throw CryptoError.sealingFailed
        }
        return combined.base64EncodedString()
    }

    static func decrypt(_ ciphertext: String, key: SymmetricKey) throws -> String {
        guard let data = Data(base64Encoded: ciphertext) else { throw CryptoError.invalidCiphertext }
        let plaintext = try AES.GCM.open(try AES.GCM.SealedBox(combined: data), using: key)
        guard let text = String(data: plaintext, encoding: .utf8) else { throw CryptoError.invalidCiphertext }
        return text
    }

    /// The text to show for a DM. Epoch 0 messages predate encryption and are plain base64.
    static func decryptMessage(_ ciphertext: String, key: SymmetricKey?, mlsEpoch: Int) -> String {
        if mlsEpoch == 0 {
            guard let data = Data(base64Encoded: ciphertext), let text = String(data: data, encoding: .utf8) else {
                return "[unreadable message]"
            }
            return text
        }
        guard let key else { return "[encrypted message - key unavailable]" }
        return (try? decrypt(ciphertext, key: key)) ?? "[encrypted message - decryption failed]"
    }
}
