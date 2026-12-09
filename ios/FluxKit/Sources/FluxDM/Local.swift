import CryptoKit
import Foundation

// What each phone keeps of an account's DM keys (src/lib/dm-keys/local.ts): the ring as last
// opened here, the backup key, this phone's device keys and its own key from before the account
// was set up. The desktop keeps it in IndexedDB; the phone keeps the same record in the Keychain
// (on this device only, readable after the first unlock), through a `DMKeyStore`.

/// One of this computer's own keys: the public half as a JWK, the private half raw (P-256, 32 bytes).
public struct DeviceKeyPair: Codable, Equatable, Sendable {
    public var publicKey: JWK
    /// base64 of the private scalar.
    public var privateKey: String

    var agreement: P256.KeyAgreement.PrivateKey {
        get throws { try P256.KeyAgreement.PrivateKey(rawRepresentation: Base64.decode(privateKey)) }
    }

    var signing: P256.Signing.PrivateKey {
        get throws { try P256.Signing.PrivateKey(rawRepresentation: Base64.decode(privateKey)) }
    }

    /// The key that receives backup keys (sealForDevice).
    static func newDeviceKey() -> DeviceKeyPair {
        let key = P256.KeyAgreement.PrivateKey()
        return DeviceKeyPair(publicKey: Keys.publicJWK(x963: key.publicKey.x963Representation, ops: []),
                             privateKey: Base64.encode(key.rawRepresentation))
    }

    /// The key that signs the versions this computer writes.
    static func newSigningKey() -> DeviceKeyPair {
        let key = P256.Signing.PrivateKey()
        return DeviceKeyPair(publicKey: Keys.publicJWK(x963: key.publicKey.x963Representation, ops: ["verify"]),
                             privateKey: Base64.encode(key.rawRepresentation))
    }
}

/// A computer's keys as first seen here.
public struct KnownDevice: Codable, Equatable, Sendable {
    public var publicKey: JWK
    public var signingKey: JWK?
    public var proof: String?
    /// When this computer took it in.
    public var takenAt: String?
}

/// A computer as announced to the person.
public struct JoinedDevice: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var platform: String
}

/// The computers that joined while `removed` (its name) was in the account.
public struct JoinedWhile: Codable, Equatable, Sendable {
    public var removed: String
    public var devices: [JoinedDevice]
}

/// A computer this one removed that holds one of the account's keys.
public struct Exposure: Codable, Equatable, Sendable {
    public var id: String
    public var name: String
}

/// The backup alert, as kept.
public enum BackupAlert: String, Codable, Sendable {
    case untrustedBackup = "untrusted-backup"
    case tampered
    case serverBehind = "server-behind"
    case removalLost = "removal-lost"
}

/// local.ts LocalAccount, field for field.
public struct LocalAccount: Codable, Equatable, Sendable {
    public var userId: String
    public var deviceId: String
    public var deviceKey: DeviceKeyPair
    public var signingKey: DeviceKeyPair
    public var installKey: StoredKey?
    public var legacyKey: StoredKey?
    public var ring: Ring?
    /// base64 of the backup key that opens `version`.
    public var backupKey: String?
    public var sealedKey: String?
    public var version: Int
    public var versionData: String?
    public var versionAt: String?
    public var contacts: [String: ContactKey]
    public var conversationKeys: [String: [String]]
    public var knownDevices: [String: KnownDevice]?
    public var contactKeys: [String: [String]]?
    public var removedDevices: [String]?
    public var replacedKeys: [String: String]?
    public var exposedKeys: [String: Exposure]?
    public var previousBackupKeys: [String]?
    public var retiredSeals: [String]?
    public var movedOn: [String: [String]]?
    public var announced: [JoinedDevice]?
    public var alert: BackupAlert?
    public var untrustedSince: Int?
    public var joinedWhile: JoinedWhile?
    /// A copy for reading (`forReading`) of a record whose ring the app trusts.
    public var reading: Bool?

    /// What the notification extension keeps to open messages: the keys that open them (the
    /// ring's, the install's and the 0.6 key, the conversation keys shared), the people's and what
    /// counts as theirs, and which keys were replaced. Not this phone's device and signing keys
    /// (their public halves only), the backup key, the versions' seals or earlier backup keys:
    /// nothing that proves this phone or writes the account's backup.
    public func forReading() -> LocalAccount {
        var copy = self
        copy.deviceKey = DeviceKeyPair(publicKey: deviceKey.publicKey, privateKey: "")
        copy.signingKey = DeviceKeyPair(publicKey: signingKey.publicKey, privateKey: "")
        copy.backupKey = nil
        copy.sealedKey = nil
        copy.versionData = nil
        copy.previousBackupKeys = nil
        copy.retiredSeals = nil
        copy.knownDevices = nil
        copy.announced = nil
        copy.alert = nil
        copy.untrustedSince = nil
        copy.joinedWhile = nil
        copy.reading = ring != nil && backupKey != nil ? true : nil
        return copy
    }

    /// A new computer: a fresh id and device keys (local.ts newDevice).
    public static func fresh(_ userId: String) -> LocalAccount {
        var account = LocalAccount(userId: userId, deviceId: "", deviceKey: .newDeviceKey(), signingKey: .newSigningKey(), installKey: nil,
                                   legacyKey: nil, ring: nil, backupKey: nil, sealedKey: nil, version: 0, contacts: [:], conversationKeys: [:])
        account.newDevice()
        return account
    }

    init(userId: String, deviceId: String, deviceKey: DeviceKeyPair, signingKey: DeviceKeyPair, installKey: StoredKey?, legacyKey: StoredKey?,
         ring: Ring?, backupKey: String?, sealedKey: String?, version: Int, contacts: [String: ContactKey], conversationKeys: [String: [String]]) {
        self.userId = userId
        self.deviceId = deviceId
        self.deviceKey = deviceKey
        self.signingKey = signingKey
        self.installKey = installKey
        self.legacyKey = legacyKey
        self.ring = ring
        self.backupKey = backupKey
        self.sealedKey = sealedKey
        self.version = version
        self.contacts = contacts
        self.conversationKeys = conversationKeys
    }

    /// A new id and new device keys: 12 random bytes, base64url.
    mutating func newDevice() {
        deviceId = Base64.url(Bytes.random(12))
        deviceKey = .newDeviceKey()
        signingKey = .newSigningKey()
    }
}

/// Where the account's record lives: the Keychain in the app, memory in tests. The 0.6 install
/// identity (`flux-crypto`) the desktop may have never exists on a phone, but the slot is kept so
/// a server from before key backups is met exactly as the desktop meets one.
public protocol DMKeyStore: Sendable {
    /// The account's record; nil when there is none. One that is there but can't be read throws:
    /// it is never replaced by a new one (that would lose the keys).
    func load(_ userId: String) throws -> LocalAccount?
    func save(_ account: LocalAccount) throws
    /// The install's 0.6-style identity, if one was made here (only against a server from before key backups).
    func legacyIdentity() -> KeyPairJWK?
    func saveLegacyIdentity(_ pair: KeyPairJWK) throws
    /// Marks the install's identity as `userId`'s unless another account took it first.
    func claimLegacyIdentity(_ userId: String) -> Bool
}

/// A store in memory, for tests.
public final class MemoryDMKeyStore: DMKeyStore, @unchecked Sendable {
    private let lock = NSLock()
    private var accounts: [String: LocalAccount] = [:]
    private var legacy: KeyPairJWK?
    private var claimedBy: String?

    public init() {}

    public func load(_ userId: String) throws -> LocalAccount? { lock.withLock { accounts[userId] } }
    public func save(_ account: LocalAccount) throws { lock.withLock { accounts[account.userId] = account } }
    public func legacyIdentity() -> KeyPairJWK? { lock.withLock { legacy } }
    public func saveLegacyIdentity(_ pair: KeyPairJWK) throws { lock.withLock { legacy = pair } }
    public func claimLegacyIdentity(_ userId: String) -> Bool {
        lock.withLock {
            if claimedBy == nil { claimedBy = userId }
            return claimedBy == userId
        }
    }
}
