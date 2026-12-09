import FluxCall
import Foundation
import Security

/// This phone's call identity for one account (docs/E2EE.md, "Identity"): the Ed25519 seed that
/// signs its MLS KeyPackages and commits, made on first use and kept in the Keychain on this
/// device only, readable after the first unlock (a call keeps going on a locked phone). It is never
/// sent anywhere and never synced or backed up. Signing out deletes it, as everything else of the
/// account; the next sign-in is a new device to the people in its calls.
///
/// Calls need nothing else of the account's keys: not the Athion password, not the DM vault.
enum CallIdentity {
    enum Failure: Error {
        case keychain(OSStatus)
    }

    private static func query(_ userId: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "me.athion.flux.call-identity",
            kSecAttrAccount as String: userId,
            // Never in iCloud Keychain.
            kSecAttrSynchronizable as String: false,
        ]
    }

    /// The seed, made and stored the first time.
    static func load(for userId: String) throws -> Data {
        var search = query(userId)
        search[kSecReturnData as String] = true
        search[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        let status = SecItemCopyMatching(search as CFDictionary, &result)
        if status == errSecSuccess, let seed = result as? Data, seed.count == DeviceKey.seedLength {
            return seed
        }
        guard status == errSecItemNotFound || status == errSecSuccess else { throw Failure.keychain(status) }
        // Missing, or not a seed: a new identity, which people in calls are told is a new device.
        SecItemDelete(query(userId) as CFDictionary)
        let seed = try DeviceKey.generate()
        var item = query(userId)
        item[kSecValueData as String] = seed
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let added = SecItemAdd(item as CFDictionary, nil)
        guard added == errSecSuccess else { throw Failure.keychain(added) }
        return seed
    }

    static func forget(_ userId: String) {
        SecItemDelete(query(userId) as CFDictionary)
    }
}
