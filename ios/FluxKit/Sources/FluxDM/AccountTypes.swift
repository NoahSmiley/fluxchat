import CryptoKit
import FluxProtocol
import Foundation

// The account's errors, notices and inner records (src/lib/dm-keys/account.ts, its top half).

public enum DMKeyMode: String, Sendable, Equatable {
    case starting, legacy, unset, ready, locked
}

/// How this phone appears in the account's list of computers.
public struct DeviceInfo: Sendable, Equatable {
    public var name: String
    public var platform: String
    public var fingerprint: String?

    public init(name: String, platform: String, fingerprint: String?) {
        self.name = name
        self.platform = platform
        self.fingerprint = fingerprint
    }
}

/// Something about a person's keys for the person here to see. `changed`: a set-up contact's key
/// isn't the one accepted here (`contact` is the new one). `unknownKey`: a message from them opened
/// only with a key never seen for them; it isn't shown.
public struct KeyNotice: Sendable, Equatable {
    public enum Kind: String, Sendable { case changed, unknownKey = "unknown-key" }

    public var userId: String
    public var kind: Kind
    public var contact: ContactKey
    /// Their key changed and then changed back to the one accepted here.
    public var back: Bool = false
    /// For `changed`: their keys this computer sees them move on from if it is accepted.
    public var before: [String]?
}

public enum UnlockFailure: String, Sendable, Equatable {
    case format, mismatch, older, stale
}

/// What unlocking answered (account.ts UnlockResult, and the rejoin's rotated).
public enum UnlockResult: Sendable, Equatable {
    case ok
    case rotated
    case failed(UnlockFailure, replacedAt: String?)

    public var ok: Bool {
        switch self {
        case .ok, .rotated: true
        case .failed: false
        }
    }
}

public struct AccountDevice: Sendable, Equatable, Identifiable {
    public var device: RingDevice
    public var lastSeen: String?
    public var current: Bool
    public var id: String { device.id }
}

/// The placeholders a message shows in place of its text (account.ts), word for word.
public enum DMText {
    public static let keyUnavailable = "[encrypted message - key unavailable]"
    public static let decryptionFailed = "[encrypted message - decryption failed]"
    public static let fromOldApp = "[sent from an old version of Flux, so it can't be read]"
    public static let copied = "[a copy of another message, so it isn't shown]"
    public static let afterReplaced = "[sealed with a key that was replaced before it was sent, so it isn't shown]"

    /// What shows in place of a DM no key opens: nothing there to forward or reply to.
    public static let unreadable: Set<String> = [keyUnavailable, decryptionFailed, fromOldApp, copied, afterReplaced]
}

/// What the account refuses, in the desktop's words, with "computer" said as "phone" where it means
/// this one, and the password where the desktop's leftover text still says recovery key (0.7's,
/// which is gone: the password is the way in now).
public enum DMKeyError: Error, Hashable, Sendable, LocalizedError {
    case alreadySetUp
    case locked
    case approvalNeeded
    case sendHeld
    case keyOutOfDate
    case notSealed(serverBehind: Bool)
    case serverTooOld
    case serverBehind
    case cantPutBack
    case removalLost
    case notesNeedKeys
    case rejoinNeeded
    case rejoinRaced
    case backupUntrusted
    case notMoving
    case vaultKeyMismatch
    case message(String)

    public var errorDescription: String? {
        switch self {
        case .alreadySetUp: "Your account was just set up on another computer"
        case .locked: "Unlock this phone to send messages"
        case .approvalNeeded: "Changing your encryption key needs you to approve it with your password first"
        case .sendHeld: "Their encryption key changed. Compare codes or accept the new key before sending."
        case .keyOutOfDate: "Your account has a newer encryption key than this phone. Enter your password to send from it again."
        case .notSealed(let behind):
            behind
                ? "Your Flux server's copy of your keys doesn't have this phone in it, as after it's restored from a backup: nothing sent from here would arrive. Put your keys back on it first."
                : "Your key backup on the server doesn't have this phone in it yet: nothing sent from here would arrive. Enter your password to add it."
        case .serverTooOld: "Your Flux server answers like an older version, so this can't be sent securely. Try again later."
        case .serverBehind: "Your Flux server has an older copy of your keys than this phone. Put yours back on it first."
        case .cantPutBack: "Your Flux server has a copy of your keys this phone can't put its own over. Enter your password here instead."
        case .removalLost: "A computer you removed is back in your key backup, as when your Flux server is restored from a backup. Remove it again first."
        case .notesNeedKeys: "Notes to yourself are sealed with your account's key, which isn't set up yet. Enter your password first."
        case .rejoinNeeded: "Your account's backup is on a line this phone can't vouch for: it joins with a new key."
        case .rejoinRaced: "Your key backup changed meanwhile. Try again."
        case .backupUntrusted: "Your key backup has changes this phone can't check. Unlock it with your password."
        case .notMoving: "Nothing to move."
        case .vaultKeyMismatch: "That password doesn't open this key backup"
        case .message(let text): text
        }
    }
}

/// JavaScript's truthiness of an optional string: nil and "" are nothing.
func present(_ value: String?) -> Bool {
    !(value ?? "").isEmpty
}

func statusOf(_ error: Error) -> Int? {
    (error as? APIError)?.status
}

func wantsApproval(_ error: Error) -> Bool {
    (error as? APIError)?.wantsApproval ?? false
}

struct Mine: Sendable {
    var id: String
    var stored: StoredKey
    var privateKey: P256.KeyAgreement.PrivateKey
    var publicKey: P256.KeyAgreement.PublicKey

    var myKey: MyKey { MyKey(id: id, privateKey: privateKey) }
    var asTheirs: TheirKey { TheirKey(id: id, publicKey: publicKey) }
}

struct TheirCurrent: Sendable {
    var id: String
    var wire: String
    var publicKey: P256.KeyAgreement.PublicKey

    var key: TheirKey { TheirKey(id: id, publicKey: publicKey) }
}

struct Theirs: Sendable {
    var current: TheirCurrent?
    var setUp: Bool
    var keys: [TheirCurrent]
    var fetchedAt: Double
}

struct Written: Sendable {
    var ring: Ring
    var backupKey: Data
    var sealedKey: String
}

/// A backup version this computer trusts: its ring, the backup key that opens it, and its sealed key.
struct Trusted: Sendable {
    var ring: Ring
    var backupKey: Data
    var sealedKey: String
    var version: Int
    /// The version's sealed data as the server holds it, when known.
    var data: String?
    /// When the server took it, when known.
    var createdAt: String?

    var written: Written { Written(ring: ring, backupKey: backupKey, sealedKey: sealedKey) }
}

/// A removal on a server gone back (removeDevice): the computer, and the new keys it is removed under.
struct Removal: Sendable {
    var deviceId: String
    var account: StoredKey
    var backupKey: Data
    var sealedKey: String
}

/// What walking the versions learned about the account's computers (account.ts Walk). A class:
/// the walk's steps change it as they go, as the desktop's do.
final class Walk: @unchecked Sendable {
    /// Every computer taken in, with the keys first seen for it (this computer's own included).
    var known: [String: KnownDevice]
    /// Computers taken in on this walk.
    var joined: [RingDevice] = []
    /// The walk of a computer joining, from the version it opened.
    var firstLook: Bool
    /// Every computer removed from the account, as this computer has seen them (in order).
    var removed: [String]
    /// The account's keys replaced on this walk, with the time of the version that replaced each.
    var replaced: [String: String] = [:]
    var tampered = false

    init(known: [String: KnownDevice], firstLook: Bool, removed: [String]) {
        self.known = known
        self.firstLook = firstLook
        self.removed = removed
    }

    func isRemoved(_ id: String) -> Bool { removed.contains(id) }

    func remove(_ id: String) {
        if !removed.contains(id) { removed.append(id) }
    }

    /// `walk.replaced[id] ??= at`.
    func replace(_ id: String, at: String) {
        if replaced[id] == nil { replaced[id] = at }
    }
}

enum CaughtUpState: Sendable {
    case current, untrusted, gap, excluded
}

/// Where the versions after a trusted one leave this computer.
struct CaughtUp {
    var walk: Walk
    var latest: KeyBackup
    var trusted: Trusted
    var state: CaughtUpState
    /// When the first version after `trusted` that it doesn't trust was written.
    var replacedAt: String?
}

enum Verdict {
    case open(Ring, Data)
    case excluded
    /// `leftOut`: signed by a computer it trusts, with nothing sealed for this one and the same account key.
    case untrusted(leftOut: Bool)
}

/// Whether a version's ring lists every computer the version seals the backup key for.
func listsItsSeals(_ ring: Ring, _ backup: KeyBackup) -> Bool {
    backup.deviceKeys.keys.allSatisfy { id in ring.devices.contains { $0.id == id } }
}

/// The account's state for the screens, read in one go.
public struct DMKeySnapshot: Sendable, Equatable {
    public var mode: DMKeyMode
    public var notices: [String: KeyNotice]
    public var alert: BackupAlert?
    public var joined: [JoinedDevice]
    public var joinedWhile: JoinedWhile?
    public var lostRemoval: Exposure?
    public var serverBehind: Bool
    public var onRecoveryKey: Bool
    public var deviceId: String?

    public static let starting = DMKeySnapshot(mode: .starting, notices: [:], alert: nil, joined: [], joinedWhile: nil, lostRemoval: nil,
                                               serverBehind: false, onRecoveryKey: false, deviceId: nil)
}
