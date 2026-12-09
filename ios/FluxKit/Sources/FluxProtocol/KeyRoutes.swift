import Foundation

// The server's DM key routes (crates/server/src/routes/keys.rs; docs/E2EE.md, "Server") as the
// desktop calls them (src/lib/api/dmKeys.ts), with the wire types in DMKeys.swift. FluxDM's
// DMKeysAPI is these, as they are; sessionHash is in APIClient.swift, beside the token. Servers
// before 0.7 answer 404 to all of them but the two public-key routes. A refusal is an APIError
// with the server's answer: `wantsApproval` for a key change that needs the password first.
extension APIClient {
    /// 0.6's upload of this computer's key: the current key until the account has a key backup,
    /// then 409.
    public func setPublicKey(_ publicKey: String) async throws {
        struct Body: Encodable, Sendable { let publicKey: String }
        let _: NoContent = try await request("PUT", "/api/users/me/public-key", body: Body(publicKey: publicKey))
    }

    /// 0.6's: someone's current key only (base64 JWK), nil when they have none.
    public func getPublicKey(_ userId: String) async throws -> String? {
        struct Answer: Decodable { let publicKey: String? }
        let answer: Answer = try await request("GET", "/api/users/\(userId.pathSafe)/public-key")
        return answer.publicKey
    }

    /// Someone's current key, whether a key backup sets it, and the keys they have had.
    public func getPublicKeys(_ userId: String) async throws -> PublicKeyHistory {
        try await request("GET", "/api/users/\(userId.pathSafe)/public-keys")
    }

    /// This account's latest key backup version (`version` nil), or that one; nil before the
    /// first. 404 for a version that doesn't exist or was pruned.
    public func getKeyBackup(version: Int?) async throws -> KeyBackup? {
        struct Answer: Decodable { let backup: KeyBackup? }
        let query = version.map { [URLQueryItem(name: "version", value: String($0))] } ?? []
        let answer: Answer = try await request("GET", "/api/users/me/dm-key-backup", query: query)
        return answer.backup
    }

    /// Every kept version's sealed backup key, newest first.
    public func listKeyBackups() async throws -> [KeyBackupVersion] {
        struct Answer: Decodable { let versions: [KeyBackupVersion] }
        let answer: Answer = try await request("GET", "/api/users/me/dm-key-backups")
        return answer.versions
    }

    /// The next version of the key backup; 409 when another was written meanwhile. `grant`: the
    /// password's approval of exactly this key change (passwordConfirm with its binding), sent in
    /// `x-flux-reauth`, which the first version and any new key need. Fields left nil aren't sent.
    public func putKeyBackup(_ write: KeyBackupWrite, grant: String?) async throws -> KeyBackupWritten {
        let headers = grant.flatMap { $0.isEmpty ? nil : ["x-flux-reauth": $0] } ?? [:]
        return try await request("PUT", "/api/users/me/dm-key-backup", body: write, headers: headers)
    }

    /// This computer started: the session becomes its, claimed with the computer's signature when
    /// there is one. 409 if the session is another computer's, 410 if this one was removed.
    public func touchDevice(_ deviceId: String, claim: DeviceClaim?) async throws {
        struct Unclaimed: Encodable, Sendable {}
        let path = "/api/users/me/dm-devices/\(deviceId.pathSafe)"
        if let claim {
            let _: NoContent = try await request("PUT", path, body: claim)
        } else {
            let _: NoContent = try await request("PUT", path, body: Unclaimed())
        }
    }

    /// When each of this account's computers last started.
    public func listDevices() async throws -> [DeviceSeen] {
        try await request("GET", "/api/users/me/dm-devices")
    }

    /// Earlier conversation keys, sealed for the other person in the DM.
    public func shareKeys(_ dmChannelId: String, data: String) async throws {
        struct Body: Encodable, Sendable { let data: String }
        let _: NoContent = try await request("POST", "/api/dms/\(dmChannelId.pathSafe)/key-shares", body: Body(data: data))
    }

    /// The shares kept for this person in the DM, oldest first.
    public func getKeyShares(_ dmChannelId: String) async throws -> [KeyShare] {
        struct Answer: Decodable { let items: [KeyShare] }
        let answer: Answer = try await request("GET", "/api/dms/\(dmChannelId.pathSafe)/key-shares")
        return answer.items
    }
}
