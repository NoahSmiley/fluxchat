import Foundation
import FluxProtocol
import Security

// What the app and its notification extension (FluxNotifications) share. Both targets compile
// this file.

/// The session token, who it belongs to and the server it is for, in the Keychain: on this device
/// only, readable after the first unlock (so a notification can be filled in on a locked phone),
/// in the access group both targets are entitled to (`FluxKeychainGroup` in their Info.plists).
enum Keychain {
    struct Stored: Codable {
        let token: String
        let user: User
        /// Nil in what a build before the notification extension saved.
        var server: URL?
    }

    /// "8656625Z2P.me.athion.flux"; nil leaves the default group (a build without the entitlement).
    private static var group: String? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "FluxKeychainGroup") as? String,
              !group.isEmpty, !group.hasPrefix("$(") else { return nil }
        return group
    }

    private static var query: [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "me.athion.flux",
            kSecAttrAccount as String: "session",
        ]
        if let group { query[kSecAttrAccessGroup as String] = group }
        return query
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

/// What the app keeps for the extension in the App Group's container: channel names by id, so a
/// notification whose message can't be fetched still says where ("New message in general"), and
/// how many are in the community, so a channel's notifications read as a group's. Without the App
/// Group (a build signed with the team's wildcard profile) there is none.
struct SharedDirectory: Codable, Equatable {
    static let appGroup = "group.me.athion.flux"

    var places: [String: String] = [:]
    var members = 0

    private static var file: URL? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup)?.appending(path: "directory.json")
    }

    /// The app has written it in this install (the App Group's container goes with the app).
    static var exists: Bool {
        file.map { FileManager.default.fileExists(atPath: $0.path(percentEncoded: false)) } ?? false
    }

    static func load() -> SharedDirectory {
        guard let file, let data = try? Data(contentsOf: file) else { return SharedDirectory() }
        return (try? JSONDecoder().decode(SharedDirectory.self, from: data)) ?? SharedDirectory()
    }

    func save() {
        guard let file = Self.file, let data = try? JSONEncoder().encode(self) else { return }
        try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    static func clear() {
        guard let file else { return }
        try? FileManager.default.removeItem(at: file)
    }
}

/// Someone without a picture, as the app draws them (Avatar in Design/Parts.swift): their initials.
enum Monogram {
    /// "M" for maya, "MR" for "maya rae".
    static func initials(of name: String) -> String {
        let words = name.split(whereSeparator: \.isWhitespace)
        guard let first = words.first?.first else { return "?" }
        let last = words.count > 1 ? words.last?.first.map(String.init) ?? "" : ""
        return (String(first) + last).uppercased()
    }
}

/// The notification categories, by name: a channel's message (Reply, Mark as read) and a DM (Mark
/// as read). The app registers them; the extension puts each notification in one.
enum PushCategory {
    static let message = "message"
    static let dm = "dm"
}
