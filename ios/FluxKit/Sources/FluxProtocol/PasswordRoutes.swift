import Foundation

// The Athion password through the Flux server (crates/server/src/routes/auth/password.rs,
// /api/auth/password/*; docs/E2EE.md, "The password"), as the desktop calls it
// (src/lib/api/password.ts). The password itself never goes anywhere: the app derives its keys
// (Password.derive) and sends only the authKey, the salt and cost a new one is made with, and the
// DM vault sealed with the unlockKey, which Athion can't open.

/// The salt and Argon2 cost to derive a login's keys with: `POST /api/auth/password/prelogin`.
public struct Prelogin: Decodable, Sendable, Equatable {
    public var salt: String
    /// nil when what the server sent isn't a cost (argon2id's fields, m, t and p whole numbers),
    /// which Password.derive refuses as it refuses a weak one.
    public var kdf: Password.Kdf?

    public init(salt: String, kdf: Password.Kdf?) {
        self.salt = salt
        self.kdf = kdf
    }

    private enum Key: String, CodingKey { case salt, kdf }

    /// Leniently, as the desktop takes them (`{salt: string; kdf: unknown}`): whatever the server
    /// sent is refused by Password.derive, with its WeakKdf, rather than here. A salt that isn't
    /// a string is "", which no derivation takes.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        salt = (try? c.decode(String.self, forKey: .salt)) ?? ""
        kdf = try? c.decode(Password.Kdf.self, forKey: .kdf)
    }
}

/// Signed in with the password: the session, and the account's vault.
public struct PasswordSignIn: Decodable, Sendable, Equatable {
    public let user: User
    public let token: String
    public let vault: DmVault

    public init(user: User, token: String, vault: DmVault) {
        self.user = user
        self.token = token
        self.vault = vault
    }
}

/// The password confirmed: the account's vault, and with a binding, the grant for that key change.
public struct PasswordConfirmed: Decodable, Sendable, Equatable {
    public let vault: DmVault
    public let grant: String?

    public init(vault: DmVault, grant: String?) {
        self.vault = vault
        self.grant = grant
    }
}

/// The account's vault as Athion has it now: its epoch, and whether it holds one (not the vault).
public struct VaultStatus: Decodable, Sendable, Equatable {
    /// Above the one this phone last had the password entered at: a password changed or reset.
    public let epoch: Int
    public let vault: Bool

    public init(epoch: Int, vault: Bool) {
        self.epoch = epoch
        self.vault = vault
    }
}

extension APIClient {
    /// The salt and cost for `login` (an email or a username; the desktop trims it first). Athion
    /// answers a made-up salt for a login it doesn't know.
    public func passwordPrelogin(_ login: String) async throws -> Prelogin {
        struct Body: Encodable, Sendable { let login: String }
        return try await request("POST", "/api/auth/password/prelogin", body: Body(login: login))
    }

    /// Signs in with the password's authKey: the session (the caller makes its signed-in client
    /// from the token) and the account's vault. 401 a wrong login or password, 409 `upgrade` an
    /// account that hasn't signed in on athion.me since passwords changed there.
    public func passwordLogin(login: String, authKey: String) async throws -> PasswordSignIn {
        struct Body: Encodable, Sendable {
            let login: String
            let authKey: String
        }
        return try await request("POST", "/api/auth/password/login", body: Body(login: login, authKey: authKey))
    }

    /// Confirms it's the signed-in person with their password's authKey: the account's vault, and
    /// with `binding`, a grant for exactly that key change (putKeyBackup's `grant`). 401 `invalid`.
    public func passwordConfirm(authKey: String, binding: KeyChange?) async throws -> PasswordConfirmed {
        struct Body: Encodable, Sendable {
            let authKey: String
            let binding: KeyChange?
        }
        return try await request("POST", "/api/auth/password/confirm", body: Body(authKey: authKey, binding: binding))
    }

    /// Makes the account's vault where it has none, at `epoch`: the epoch. 409 `exists` (another
    /// computer made one) or `epoch` (a reset by email since).
    public func passwordVault(authKey: String, dmVault: String, epoch: Int) async throws -> Int {
        struct Body: Encodable, Sendable {
            let authKey: String
            let dmVault: String
            let epoch: Int
        }
        let answer: Epoch = try await request("POST", "/api/auth/password/vault", body: Body(authKey: authKey, dmVault: dmVault, epoch: epoch))
        return answer.epoch
    }

    /// Replaces the vault (`current`, as this phone read it) with a key change's new one: the
    /// epoch, which stays. 409 `changed` when the vault isn't `current` any more.
    public func passwordVaultReplace(authKey: String, dmVault: String, current: String) async throws -> Int {
        struct Body: Encodable, Sendable {
            let authKey: String
            let dmVault: String
            let current: String
        }
        let answer: Epoch = try await request(
            "POST", "/api/auth/password/vault-replace", body: Body(authKey: authKey, dmVault: dmVault, current: current)
        )
        return answer.epoch
    }

    /// The account's vault epoch and whether it holds one. Not a password check. An epoch above
    /// the one the server knew ends every session of the account: 401 `password_changed`.
    public func passwordVaultStatus() async throws -> VaultStatus {
        try await request("GET", "/api/auth/password/vault-status")
    }

    /// A new password: its salt and cost and Flux's authKey, proven by the old one's. Athion drops
    /// the vault and moves its epoch on (the new epoch, answered), and every other session ends.
    public func passwordChange(oldAuthKey: String, salt: String, kdf: Password.Kdf, authKey: String) async throws -> Int {
        struct Body: Encodable, Sendable {
            let oldAuthKey: String
            let salt: String
            let kdf: Password.Kdf
            let authKey: String
        }
        let answer: Epoch = try await request(
            "POST", "/api/auth/password/change", body: Body(oldAuthKey: oldAuthKey, salt: salt, kdf: kdf, authKey: authKey)
        )
        return answer.epoch
    }

    /// Test deployments only (404 otherwise): the grant for a key change without the password.
    public func testReauth(_ change: KeyChange) async throws -> String {
        struct Answer: Decodable {
            let status: String?
            let grant: String
        }
        let answer: Answer = try await request("POST", "/api/auth/test-reauth", body: change)
        return answer.grant
    }
}

/// `{epoch}`: what the vault writes and a password change answer.
private struct Epoch: Decodable {
    let epoch: Int
}
