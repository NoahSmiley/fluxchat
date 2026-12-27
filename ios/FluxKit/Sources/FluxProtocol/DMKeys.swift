import Foundation

// The server's DM key routes as the desktop calls them (src/lib/api/dmKeys.ts, src/lib/api/password.ts;
// crates/server/src/routes/keys.rs and auth/password.rs). Field names are the wire's.

/// Someone's DM keys: `GET /api/users/{id}/public-keys`.
public struct PublicKeyHistory: Codable, Sendable, Equatable {
    public struct Entry: Codable, Sendable, Equatable {
        /// base64 of the JWK's JSON.
        public var publicKey: String
        public var firstSeen: String?
        public var lastSeen: String?

        public init(publicKey: String, firstSeen: String? = nil, lastSeen: String? = nil) {
            self.publicKey = publicKey
            self.firstSeen = firstSeen
            self.lastSeen = lastSeen
        }
    }

    /// The key they send with now (base64 JWK).
    public var current: String?
    /// The current key comes from a key backup: it changes only when they start over, remove a
    /// computer or rotate.
    public var setUp: Bool
    /// Keys they have had, most recently seen first (the server keeps 256).
    public var keys: [Entry]

    public init(current: String?, setUp: Bool, keys: [Entry]) {
        self.current = current
        self.setUp = setUp
        self.keys = keys
    }
}

/// One version of the account's key backup: `GET /api/users/me/dm-key-backup[?version=n]`.
public struct KeyBackup: Codable, Sendable, Equatable {
    public var version: Int
    /// The ring's current key (base64 JWK).
    public var publicKey: String
    /// The backup key sealed with the account's vault key ("vault1."), or a 0.7 recovery key.
    public var sealedKey: String
    /// The backup key sealed for each computer, by device id.
    public var deviceKeys: [String: String]
    /// The ring sealed by the backup key.
    public var data: String
    public var createdAt: String
    /// The computer that wrote it, and its signature over it.
    public var writer: String?
    public var signature: String?

    public init(version: Int, publicKey: String, sealedKey: String, deviceKeys: [String: String], data: String,
                createdAt: String, writer: String? = nil, signature: String? = nil) {
        self.version = version
        self.publicKey = publicKey
        self.sealedKey = sealedKey
        self.deviceKeys = deviceKeys
        self.data = data
        self.createdAt = createdAt
        self.writer = writer
        self.signature = signature
    }
}

/// `PUT /api/users/me/dm-key-backup`.
public struct KeyBackupWrite: Codable, Sendable, Equatable {
    /// The version this one replaces (0 for the first); 409 if another was written meanwhile.
    public var expectedVersion: Int
    public var publicKey: String
    public var sealedKey: String
    public var deviceKeys: [String: String]
    public var data: String
    public var pastPublicKeys: [String]
    public var writer: String?
    public var signature: String?
    /// Computers this version removes (needs a grant).
    public var removeDevices: [String]?
    /// Starting over: every other session of the account is signed out (needs a grant).
    public var signOutOthers: Bool?
    /// SHA-256 of the write key this version's backup key makes.
    public var writeVerifier: String
    /// The write key of the backup key of the version this one replaces.
    public var writeProof: String?

    public init(expectedVersion: Int, publicKey: String, sealedKey: String, deviceKeys: [String: String], data: String,
                pastPublicKeys: [String], writer: String?, signature: String?, removeDevices: [String]? = nil,
                signOutOthers: Bool? = nil, writeVerifier: String, writeProof: String? = nil) {
        self.expectedVersion = expectedVersion
        self.publicKey = publicKey
        self.sealedKey = sealedKey
        self.deviceKeys = deviceKeys
        self.data = data
        self.pastPublicKeys = pastPublicKeys
        self.writer = writer
        self.signature = signature
        self.removeDevices = removeDevices
        self.signOutOthers = signOutOthers
        self.writeVerifier = writeVerifier
        self.writeProof = writeProof
    }
}

/// What `PUT /api/users/me/dm-key-backup` answers.
public struct KeyBackupWritten: Codable, Sendable, Equatable {
    public var version: Int
    public var createdAt: String?

    public init(version: Int, createdAt: String?) {
        self.version = version
        self.createdAt = createdAt
    }
}

/// One entry of `GET /api/users/me/dm-key-backups`, newest first.
public struct KeyBackupVersion: Codable, Sendable, Equatable {
    public var version: Int
    public var sealedKey: String
    public var createdAt: String

    public init(version: Int, sealedKey: String, createdAt: String) {
        self.version = version
        self.sealedKey = sealedKey
        self.createdAt = createdAt
    }
}

/// A computer saying which one a session is: its signing key (base64 of the JWK's JSON), and its
/// signature over the account, the computer and the session.
public struct DeviceClaim: Codable, Sendable, Equatable {
    public var signingKey: String
    public var proof: String

    public init(signingKey: String, proof: String) {
        self.signingKey = signingKey
        self.proof = proof
    }
}

/// `GET /api/users/me/dm-devices`: when each of your computers first and last started (its name is
/// sealed in your key backup, which only your computers open).
public struct DeviceSeen: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var createdAt: String
    public var lastSeen: String

    public init(id: String, createdAt: String, lastSeen: String) {
        self.id = id
        self.createdAt = createdAt
        self.lastSeen = lastSeen
    }
}

/// A conversation key re-share kept for this person: `GET /api/dms/{id}/key-shares`.
public struct KeyShare: Codable, Sendable, Equatable {
    public var id: String
    public var senderId: String
    public var data: String
    public var createdAt: String

    public init(id: String, senderId: String, data: String, createdAt: String) {
        self.id = id
        self.senderId = senderId
        self.data = data
        self.createdAt = createdAt
    }
}

/// A key change, named before it is confirmed with the password: its grant allows that change only.
public struct KeyChange: Codable, Sendable, Equatable {
    public enum Action: String, Codable, Sendable {
        case setup
        case startOver = "start-over"
        case remove
        case rotate
    }

    public var action: Action
    public var deviceId: String?
    public var keyId: String

    public init(action: Action, deviceId: String? = nil, keyId: String) {
        self.action = action
        self.deviceId = deviceId
        self.keyId = keyId
    }
}

/// The account's DM vault on the server: V sealed with the password's unlockKey, or none, and its epoch.
public struct DmVault: Codable, Sendable, Equatable {
    public var dmVault: String?
    /// Goes up when a password changed or reset drops the vault.
    public var epoch: Int

    public init(dmVault: String?, epoch: Int) {
        self.dmVault = dmVault
        self.epoch = epoch
    }
}
