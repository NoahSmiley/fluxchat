import Foundation
import KeychainAccess

/// The two secrets the app keeps: the session token and the E2EE identity key.
enum KeychainStore {
    private static let keychain = Keychain(service: Config.keychainService)
    private static let sessionTokenKey = "flux-session-token"
    private static let identityKeyKey = "flux-identity-private-key"

    static var sessionToken: String? {
        get { try? keychain.get(sessionTokenKey) }
        set {
            if let newValue {
                try? keychain.set(newValue, key: sessionTokenKey)
            } else {
                try? keychain.remove(sessionTokenKey)
            }
        }
    }

    /// The raw 32-byte P-256 private key.
    static var identityKey: Data? {
        get { try? keychain.getData(identityKeyKey) }
        set {
            if let newValue {
                try? keychain.set(newValue, key: identityKeyKey)
            } else {
                try? keychain.remove(identityKeyKey)
            }
        }
    }
}
