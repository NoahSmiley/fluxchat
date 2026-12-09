import FluxDM
import FluxProtocol
import Foundation
import Security

// The phone's DM keys (docs/E2EE.md, "Keys"): the record the desktop keeps in IndexedDB, here in the
// Keychain, on this device only (never in a backup, never on another phone), readable after the
// first unlock (so a DM's notification can be opened on a locked phone), in the access group the
// app and its notification extension share. The app writes it; the extension only reads it. Both
// targets compile this file.

/// The account's record (FluxDM LocalAccount), one Keychain item per user id.
final class KeychainDMKeyStore: DMKeyStore, @unchecked Sendable {
    static let service = "me.athion.flux.dm-keys"
    /// The install's 0.6-style identity and who claimed it (only ever made against a server from
    /// before key backups, which the phone never meets; kept so it is met as the desktop meets one).
    private static let legacyAccount = "legacy-identity"
    private static let legacyClaim = "legacy-claimed-by"
    private let lock = NSLock()

    /// "8656625Z2P.me.athion.flux"; nil leaves the default group (a build without the entitlement).
    private static var group: String? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "FluxKeychainGroup") as? String,
              !group.isEmpty, !group.hasPrefix("$(") else { return nil }
        return group
    }

    private static func query(_ account: String) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        if let group { query[kSecAttrAccessGroup as String] = group }
        return query
    }

    static func read(_ account: String) -> Data? {
        var search = query(account)
        search[kSecReturnData as String] = true
        search[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        guard SecItemCopyMatching(search as CFDictionary, &result) == errSecSuccess else { return nil }
        return result as? Data
    }

    static func write(_ data: Data, _ account: String) throws {
        let item = query(account)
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

    func load(_ userId: String) throws -> LocalAccount? {
        try lock.withLock {
            guard let data = Self.read(userId) else { return nil }
            return try JSONDecoder().decode(LocalAccount.self, from: data)
        }
    }

    func save(_ account: LocalAccount) throws {
        let data = try JSONEncoder().encode(account)
        try lock.withLock { try Self.write(data, account.userId) }
    }

    func legacyIdentity() -> KeyPairJWK? {
        Self.read(Self.legacyAccount).flatMap { try? JSONDecoder().decode(KeyPairJWK.self, from: $0) }
    }

    func saveLegacyIdentity(_ pair: KeyPairJWK) throws {
        try Self.write(try JSONEncoder().encode(pair), Self.legacyAccount)
    }

    func claimLegacyIdentity(_ userId: String) -> Bool {
        lock.withLock {
            if let claimed = Self.read(Self.legacyClaim).map({ String(decoding: $0, as: UTF8.self) }) { return claimed == userId }
            try? Self.write(Data(userId.utf8), Self.legacyClaim)
            return true
        }
    }

    /// Signing out leaves no DM key on the phone: every item of the service, every account's.
    static func wipe() {
        var all: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service]
        if let group { all[kSecAttrAccessGroup as String] = group }
        SecItemDelete(all as CFDictionary)
    }
}

/// The vault epoch the password was last entered at here, kept with the keys (a reinstall that
/// loses them loses it), and the Argon2 cost each login last took (src/stores/password.ts pinKdf:
/// not a secret, so in the app's defaults).
final class PhonePasswordMemory: PasswordMemory, @unchecked Sendable {
    private static let pinPrefix = "flux-kdf:"
    private let defaults = UserDefaults.standard

    private static func loginKey(_ login: String) -> String {
        pinPrefix + login.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    func vaultEpochSeen(_ userId: String) -> Int {
        guard let data = KeychainDMKeyStore.read("vault-epoch:\(userId)"), let epoch = Int(String(decoding: data, as: UTF8.self)), epoch > 0 else { return 0 }
        return epoch
    }

    /// Never goes back: a stale answer can't hide a reset.
    func sawVaultEpoch(_ userId: String, _ epoch: Int) {
        guard epoch > vaultEpochSeen(userId) else { return }
        try? KeychainDMKeyStore.write(Data(String(epoch).utf8), "vault-epoch:\(userId)")
    }

    func pinnedKdf(_ login: String) -> Password.Kdf? {
        guard let data = defaults.data(forKey: Self.loginKey(login)), let kdf = try? JSONDecoder().decode(Password.Kdf.self, from: data),
              kdf.acceptable else { return nil }
        return kdf
    }

    /// Pinned no higher than the cost this app issues, so a server's made-up success can't pin a
    /// cost that locks this phone out.
    func pinKdf(_ login: String, _ kdf: Password.Kdf) {
        let issued = Password.issued
        let capped = Password.Kdf(alg: kdf.alg, m: min(kdf.m, issued.m), t: min(kdf.t, issued.t), p: min(kdf.p, issued.p))
        if let pinned = pinnedKdf(login), !(capped.m >= pinned.m && capped.t >= pinned.t && capped.p >= pinned.p) { return }
        if let data = try? JSONEncoder().encode(capped) { defaults.set(data, forKey: Self.loginKey(login)) }
    }

    func forgetKdfPins() {
        for key in defaults.dictionaryRepresentation().keys where key.hasPrefix(Self.pinPrefix) { defaults.removeObject(forKey: key) }
    }
}
