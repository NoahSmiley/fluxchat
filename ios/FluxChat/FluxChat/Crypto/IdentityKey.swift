import CryptoKit
import Foundation

enum CryptoError: LocalizedError {
    case missingPublicKey
    case invalidPublicKey
    case invalidCiphertext
    case sealingFailed

    var errorDescription: String? {
        switch self {
        case .missingPublicKey: "This user hasn't set up encryption yet"
        case .invalidPublicKey: "This user's public key is invalid"
        case .invalidCiphertext: "The encrypted data is malformed"
        case .sealingFailed: "Encryption failed"
        }
    }
}

/// This device's long-term P-256 key pair. The private key never leaves the keychain; the public
/// key is published as base64(JSON JWK), the shape the web client's `exportKey("jwk")` produces.
enum IdentityKey {
    static func loadOrCreate() -> P256.KeyAgreement.PrivateKey {
        if let raw = KeychainStore.identityKey,
           let key = try? P256.KeyAgreement.PrivateKey(rawRepresentation: raw) {
            return key
        }
        let key = P256.KeyAgreement.PrivateKey()
        KeychainStore.identityKey = key.rawRepresentation
        return key
    }

    static func exportPublicKey(_ key: P256.KeyAgreement.PublicKey) -> String {
        // x963 is 0x04 || x[32] || y[32].
        let point = key.x963Representation
        let x = point.dropFirst().prefix(32).base64URLEncodedString()
        let y = point.suffix(32).base64URLEncodedString()
        let jwk = #"{"kty":"EC","crv":"P-256","x":"\#(x)","y":"\#(y)"}"#
        return Data(jwk.utf8).base64EncodedString()
    }

    static func importPublicKey(_ base64JWK: String) throws -> P256.KeyAgreement.PublicKey {
        struct JWK: Decodable {
            let x: String
            let y: String
        }
        guard let json = Data(base64Encoded: base64JWK),
              let jwk = try? JSONDecoder().decode(JWK.self, from: json),
              let x = Data(base64URLEncoded: jwk.x), x.count == 32,
              let y = Data(base64URLEncoded: jwk.y), y.count == 32
        else {
            throw CryptoError.invalidPublicKey
        }
        return try P256.KeyAgreement.PublicKey(x963Representation: Data([0x04]) + x + y)
    }
}
