import FluxCall
import Foundation
import Security

/// This phone's call identity for one account (docs/E2EE.md, "Identity"): the Ed25519 seed that
/// signs its MLS KeyPackages and commits, made on first use and kept in the Keychain:
///
/// - in an access group of the app's own (`FluxCallKeychainGroup`), not the one it shares with the
///   notification extension, which never needs it;
/// - on this device only, readable after the first unlock (a call goes on with the phone locked),
///   never synced or backed up;
/// - kept across sign-outs, as the desktop keeps its device key: a server that ends a session
///   can't make the phone a new device to everyone in its calls. A reinstall is a new device:
///   the Keychain outlives deleting the app, so the first launch after an install (nothing in
///   the app's own defaults yet) deletes what an earlier install left.
///
/// The seed is never sent anywhere. It is read, used to make the call's member, and wiped.
/// Calls need nothing else of the account's keys: not the Athion password, not the DM vault.
enum CallIdentity {
    enum Failure: Error {
        case keychain(OSStatus)
    }

    private static let service = "me.athion.flux.call-identity"
    private static let installedKey = "FluxCallIdentityInstalled"

    /// "8656625Z2P.me.athion.flux.calls"; nil leaves the default group (a build without it).
    private static var group: String? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "FluxCallKeychainGroup") as? String,
              !group.isEmpty, !group.hasPrefix("$(") else { return nil }
        return group
    }

    private static func query(_ userId: String) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: userId,
            kSecAttrSynchronizable as String: false,
        ]
        if let group { query[kSecAttrAccessGroup as String] = group }
        return query
    }

    /// Runs `body` with the seed (made and stored the first time), then wipes the seed from memory.
    static func withSeed<T>(for userId: String, _ body: (Data) throws -> T) throws -> T {
        var seed = try load(userId)
        defer { seed.wipe() }
        return try body(seed)
    }

    private static func load(_ userId: String) throws -> Data {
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
        var seed = try DeviceKey.generate()
        var item = query(userId)
        item[kSecValueData as String] = seed
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let added = SecItemAdd(item as CFDictionary, nil)
        guard added == errSecSuccess else {
            seed.wipe()
            throw Failure.keychain(added)
        }
        return seed
    }

    /// Once per install, at launch (FluxApp): every call identity an earlier install left in the
    /// Keychain goes, in any group this app can reach (the first builds kept them in the group the
    /// extension shares), before anything could use one.
    static func forgetEarlierInstalls() {
        let defaults = UserDefaults.standard
        guard !defaults.bool(forKey: installedKey) else { return }
        SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service] as CFDictionary)
        defaults.set(true, forKey: installedKey)
    }
}
