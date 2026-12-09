import FluxDM
import FluxProtocol
import Foundation
import Security

// The phone's DM keys (docs/E2EE.md, "Keys"): the record the desktop keeps in IndexedDB, here in the
// Keychain, on this device only (never in a backup, never on another phone), readable after the
// first unlock (so a DM's notification can be opened on a locked phone). Both targets compile this
// file.
//
// Two Keychain access groups hold it:
//
// - The app's own (`FluxDMKeychainGroup`, "<team>.me.athion.flux.keys"): the whole record, with
//   this phone's device and signing keys, the account's backup key and the versions' seals, the
//   vault epoch and the Argon2 cost pins. Only the app is entitled to it.
// - The one the app shares with its notification extension (`FluxKeychainGroup`): the session,
//   and a copy of the record for reading (`LocalAccount.forReading`): the keys that open messages
//   and the people's, without what proves this phone or writes the account's backup. The app
//   writes it with the record; the extension can't write the record at all.
//
// Builds before this kept the whole record in the shared group: the first start moves it
// (`moveFromShared`). The Keychain outlives deleting the app: the first launch of an install
// (`InstallCheck`) deletes what an earlier one left.

/// Generic password items in one access group.
enum KeychainItems {
    /// "8656625Z2P.me.athion.flux", shared with the extension; nil leaves the default group (a
    /// build without the entitlement).
    static var shared: String? { group("FluxKeychainGroup") }
    /// "8656625Z2P.me.athion.flux.keys", the app's own. Nil in the extension.
    static var app: String? { group("FluxDMKeychainGroup") }

    private static func group(_ key: String) -> String? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: key) as? String,
              !group.isEmpty, !group.hasPrefix("$(") else { return nil }
        return group
    }

    static func query(_ service: String, _ account: String?, _ group: String?) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrSynchronizable as String: false,
        ]
        if let account { query[kSecAttrAccount as String] = account }
        if let group { query[kSecAttrAccessGroup as String] = group }
        return query
    }

    static func read(_ service: String, _ account: String, _ group: String?) -> Data? {
        var search = query(service, account, group)
        search[kSecReturnData as String] = true
        search[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        guard SecItemCopyMatching(search as CFDictionary, &result) == errSecSuccess else { return nil }
        return result as? Data
    }

    static func write(_ data: Data, _ service: String, _ account: String, _ group: String?) throws {
        let item = query(service, account, group)
        let update: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        var status = SecItemUpdate(item as CFDictionary, update as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(item.merging(update) { _, new in new } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
    }

    static func delete(_ service: String, _ account: String? = nil, _ group: String?) {
        SecItemDelete(query(service, account, group) as CFDictionary)
    }

    /// Every item of `service` in `group`: its account and data.
    static func all(_ service: String, _ group: String?) -> [(account: String, data: Data)] {
        var search = query(service, nil, group)
        search[kSecReturnData as String] = true
        search[kSecReturnAttributes as String] = true
        search[kSecMatchLimit as String] = kSecMatchLimitAll
        var result: AnyObject?
        guard SecItemCopyMatching(search as CFDictionary, &result) == errSecSuccess, let items = result as? [[String: Any]] else { return [] }
        return items.compactMap { item in
            guard let account = item[kSecAttrAccount as String] as? String, let data = item[kSecValueData as String] as? Data else { return nil }
            return (account, data)
        }
    }
}

/// The account's record (FluxDM LocalAccount), one Keychain item per user id. The app's store
/// (`.app`) keeps the whole record in its own group and the copy for reading in the shared one;
/// the extension's (`.reader`) reads that copy and writes nothing.
final class KeychainDMKeyStore: DMKeyStore, @unchecked Sendable {
    enum Role: Sendable {
        case app
        case reader
    }

    struct ReaderCantWrite: Error {}

    static let service = "me.athion.flux.dm-keys"
    static let readerService = "me.athion.flux.dm-reader"
    /// The install's 0.6-style identity and who claimed it (only ever made against a server from
    /// before key backups, which the phone never meets; kept so it is met as the desktop meets one).
    private static let legacyAccount = "legacy-identity"
    private static let legacyClaim = "legacy-claimed-by"
    private static let movedKey = "FluxDMKeysMoved"
    private static let lock = NSLock()

    let role: Role

    init(role: Role = .app) {
        self.role = role
    }

    func load(_ userId: String) throws -> LocalAccount? {
        try Self.lock.withLock {
            switch role {
            case .app:
                Self.moveFromShared()
                guard let data = KeychainItems.read(Self.service, userId, KeychainItems.app) else { return nil }
                return try JSONDecoder().decode(LocalAccount.self, from: data)
            case .reader:
                guard let data = KeychainItems.read(Self.readerService, userId, KeychainItems.shared) else { return nil }
                let copy = try JSONDecoder().decode(LocalAccount.self, from: data)
                // Only ever a copy for reading: a whole record here isn't the app's.
                return copy.backupKey == nil ? copy : nil
            }
        }
    }

    func save(_ account: LocalAccount) throws {
        guard role == .app else { throw ReaderCantWrite() }
        let whole = try JSONEncoder().encode(account)
        let reading = try JSONEncoder().encode(account.forReading())
        try Self.lock.withLock {
            try KeychainItems.write(whole, Self.service, account.userId, KeychainItems.app)
            try KeychainItems.write(reading, Self.readerService, account.userId, KeychainItems.shared)
        }
    }

    func legacyIdentity() -> KeyPairJWK? {
        guard role == .app else { return nil }
        return KeychainItems.read(Self.service, Self.legacyAccount, KeychainItems.app).flatMap { try? JSONDecoder().decode(KeyPairJWK.self, from: $0) }
    }

    func saveLegacyIdentity(_ pair: KeyPairJWK) throws {
        guard role == .app else { throw ReaderCantWrite() }
        try KeychainItems.write(try JSONEncoder().encode(pair), Self.service, Self.legacyAccount, KeychainItems.app)
    }

    func claimLegacyIdentity(_ userId: String) -> Bool {
        guard role == .app else { return false }
        return Self.lock.withLock {
            if let claimed = KeychainItems.read(Self.service, Self.legacyClaim, KeychainItems.app).map({ String(decoding: $0, as: UTF8.self) }) {
                return claimed == userId
            }
            try? KeychainItems.write(Data(userId.utf8), Self.service, Self.legacyClaim, KeychainItems.app)
            return true
        }
    }

    /// Signing out leaves no DM key on the phone: every item of the record's services, in both
    /// groups, every account's (the Argon2 cost pins stay: they are no secret, and only ever raise
    /// what the phone asks of a server).
    static func wipe() {
        lock.withLock {
            KeychainItems.delete(service, nil, KeychainItems.app)
            KeychainItems.delete(service, nil, KeychainItems.shared)
            KeychainItems.delete(readerService, nil, KeychainItems.shared)
        }
    }

    /// Once: what a build before the split kept in the shared group (the record, the legacy
    /// identity, the vault epoch) moves to the app's group, with a copy for reading beside it.
    /// Nothing is deleted there before its copy is in place; a build without the app's group
    /// leaves the items where they are.
    static func moveFromShared() {
        let defaults = UserDefaults.standard
        // Without the two groups named, a query reaches every group the app can: nothing moves.
        guard !defaults.bool(forKey: movedKey), let app = KeychainItems.app, let shared = KeychainItems.shared, app != shared else { return }
        var moved = true
        for item in KeychainItems.all(service, shared) {
            do {
                try KeychainItems.write(item.data, service, item.account, app)
                if let account = try? JSONDecoder().decode(LocalAccount.self, from: item.data) {
                    try KeychainItems.write(try JSONEncoder().encode(account.forReading()), readerService, item.account, shared)
                }
                KeychainItems.delete(service, item.account, shared)
            } catch {
                moved = false
            }
        }
        if moved { defaults.set(true, forKey: movedKey) }
    }
}

/// The vault epoch the password was last entered at here, kept with the keys (a reinstall that
/// loses them loses it), and the Argon2 cost each account last took (src/stores/password.ts
/// pinKdf), in the app's own Keychain group, by user id: a server can't move the pin by naming
/// another email, and a new vault epoch doesn't forget it.
final class PhonePasswordMemory: PasswordMemory, @unchecked Sendable {
    static let pinService = "me.athion.flux.kdf-pin"
    /// What builds before kept, by login, in the app's defaults.
    private static let oldPinPrefix = "flux-kdf:"

    func vaultEpochSeen(_ userId: String) -> Int {
        guard let data = KeychainItems.read(KeychainDMKeyStore.service, "vault-epoch:\(userId)", KeychainItems.app),
              let epoch = Int(String(decoding: data, as: UTF8.self)), epoch > 0 else { return 0 }
        return epoch
    }

    /// Never goes back: a stale answer can't hide a reset.
    func sawVaultEpoch(_ userId: String, _ epoch: Int) {
        guard epoch > vaultEpochSeen(userId) else { return }
        try? KeychainItems.write(Data(String(epoch).utf8), KeychainDMKeyStore.service, "vault-epoch:\(userId)", KeychainItems.app)
    }

    func pinnedKdf(_ owner: Password.PinOwner) -> Password.Kdf? {
        if case .login(let login) = owner { adoptOldPin(login) }
        guard let data = KeychainItems.read(Self.pinService, owner.key, KeychainItems.app),
              let kdf = try? JSONDecoder().decode(Password.Kdf.self, from: data), kdf.acceptable else { return nil }
        return kdf
    }

    func pinKdf(_ owner: Password.PinOwner, _ kdf: Password.Kdf) {
        guard let raised = Password.raisedPin(pinnedKdf(owner), kdf), let data = try? JSONEncoder().encode(raised) else { return }
        try? KeychainItems.write(data, Self.pinService, owner.key, KeychainItems.app)
    }

    /// A build before this kept a login's pin in the app's defaults: it moves to the Keychain (the
    /// higher of the two) the first time that login is looked up.
    private func adoptOldPin(_ login: String) {
        let defaults = UserDefaults.standard
        let key = Self.oldPinPrefix + Password.loginKey(login)
        guard let data = defaults.data(forKey: key) else { return }
        defaults.removeObject(forKey: key)
        guard let kdf = try? JSONDecoder().decode(Password.Kdf.self, from: data), kdf.acceptable,
              let raised = Password.raisedPin(pinnedKdf(.login(login)), kdf), let encoded = try? JSONEncoder().encode(raised) else { return }
        try? KeychainItems.write(encoded, Self.pinService, Password.PinOwner.login(login).key, KeychainItems.app)
    }
}

/// The first launch of an install. The Keychain outlives deleting the app, so what an earlier
/// install left there (its session, its DM keys and the extension's copy, its cost pins) goes
/// before anything reads it. An update isn't an install: its defaults are there from before.
enum InstallCheck {
    static let seenKey = "FluxInstallSeen"

    /// In the App Group's defaults too, for the extension: it reads nothing of the Keychain's
    /// until the app has looked (`extensionMayRead`).
    static func run() {
        let defaults = UserDefaults.standard
        guard !defaults.bool(forKey: seenKey) else { return }
        let bundle = Bundle.main.bundleIdentifier ?? ""
        let earlier = !(defaults.persistentDomain(forName: bundle) ?? [:]).isEmpty
        if !earlier { clearLeftovers() }
        defaults.set(true, forKey: seenKey)
        UserDefaults(suiteName: SharedDirectory.appGroup)?.set(true, forKey: seenKey)
    }

    /// Everything of the app's in the Keychain but the call identity, which clears its own
    /// (Call/CallIdentity.swift).
    static func clearLeftovers() {
        Keychain.clear()
        KeychainDMKeyStore.wipe()
        KeychainItems.delete(PhonePasswordMemory.pinService, nil, KeychainItems.app)
    }

    /// The extension's side: the app has run since it was installed (it says so in the App
    /// Group's defaults, or, before it did, it wrote the channel names there). Without the App
    /// Group (a build without it) there is nothing to tell by.
    static var extensionMayRead: Bool {
        guard let shared = UserDefaults(suiteName: SharedDirectory.appGroup),
              FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: SharedDirectory.appGroup) != nil else { return true }
        return shared.bool(forKey: seenKey) || SharedDirectory.exists
    }
}
