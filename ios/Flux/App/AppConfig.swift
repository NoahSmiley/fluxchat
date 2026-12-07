import Foundation
import FluxProtocol
import Security

enum AppConfig {
    /// The Flux server. Debug builds use the private dev stack (ios/scripts/devstack.sh), release
    /// builds flux.athion.me; a debug run can be pointed elsewhere with `-FluxServerURL <address>`.
    static var serverURL: URL {
        #if DEBUG
        if let override = UserDefaults.standard.string(forKey: "FluxServerURL"), let url = URL(string: override) {
            return url
        }
        #endif
        let configured = Bundle.main.object(forInfoDictionaryKey: "FluxServerURL") as? String
        return URL(string: configured ?? "https://flux.athion.me")!
    }

    /// `-FluxSilent YES` (debug builds): nothing plays sound. Tests and screenshots run with it, as
    /// the simulator plays through the Mac's speakers: videos start muted, and web players can't
    /// start at all.
    static var silent: Bool {
        #if DEBUG
        return UserDefaults.standard.bool(forKey: "FluxSilent")
        #else
        return false
        #endif
    }
}

/// The session token and who it belongs to, in the Keychain: on this device only, readable
/// after the first unlock (so a later notification extension can read it too).
enum Keychain {
    struct Stored: Codable {
        let token: String
        let user: User
    }

    private static var query: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "me.athion.flux",
            kSecAttrAccount as String: "session",
        ]
    }

    static func load() -> Stored? {
        var search = query
        search[kSecReturnData as String] = true
        search[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        guard SecItemCopyMatching(search as CFDictionary, &result) == errSecSuccess, let data = result as? Data else { return nil }
        return try? JSONDecoder().decode(Stored.self, from: data)
    }

    static func save(_ stored: Stored) {
        guard let data = try? JSONEncoder().encode(stored) else { return }
        clear()
        var item = query
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(item as CFDictionary, nil)
    }

    static func clear() {
        SecItemDelete(query as CFDictionary)
    }
}
