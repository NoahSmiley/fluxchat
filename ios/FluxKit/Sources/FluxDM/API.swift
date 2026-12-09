import FluxProtocol
import Foundation

/// The server's DM key routes as the account uses them (src/lib/dm-keys/account.ts DMKeysApi).
/// `APIClient` in the app; a fake in tests. A failure is an `APIError` with the server's status
/// (and its body: `{"reauth": true}` on a 403 that wants an approval).
public protocol DMKeysAPI: Sendable {
    /// 0.6's upload of this computer's key.
    func setPublicKey(_ publicKey: String) async throws
    /// 0.6's: someone's current key only.
    func getPublicKey(_ userId: String) async throws -> String?
    func getPublicKeys(_ userId: String) async throws -> PublicKeyHistory
    /// The latest version (`version` nil), or that one; nil before the first.
    func getKeyBackup(version: Int?) async throws -> KeyBackup?
    func listKeyBackups() async throws -> [KeyBackupVersion]
    /// `grant`: a fresh approval, which a version that changes the account's key needs.
    func putKeyBackup(_ write: KeyBackupWrite, grant: String?) async throws -> KeyBackupWritten
    func touchDevice(_ deviceId: String, claim: DeviceClaim?) async throws
    func listDevices() async throws -> [DeviceSeen]
    /// SHA-256 of this session's token, base64.
    func sessionHash() async throws -> String
    func shareKeys(_ dmChannelId: String, data: String) async throws
    func getKeyShares(_ dmChannelId: String) async throws -> [KeyShare]
}
