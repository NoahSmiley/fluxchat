import Foundation
@testable import FluxDM
@testable import FluxProtocol

// What a stolen computer of the account can do through its own session, by every rule the honest
// server holds it to (crates/server/src/routes/keys.rs put_backup): tests and the scenario
// simulator use it (src/lib/dm-keys/__tests__/hostile.ts).

/// One ordinary version `thief` writes: the same account key and backup key as the latest, the
/// backup key sealed for every computer the latest version seals it for, signed by `thief`, showing
/// the write key. Only the sealed ring, which the server can't read, is the thief's: `ring`.
/// Whether the server took it.
func ordinaryWrite(_ thief: Computer, _ ring: Ring) async throws -> Bool {
    let api = thief.api!
    guard let local = await thief.account.local else { throw FakeError("DM keys not started") }
    let userId = thief.account.userId
    guard let held = local.backupKey else { return false }
    let backupKey = try Base64.decode(held)
    guard let latest = (try? await api.getKeyBackup(version: nil)) ?? nil else { return false }
    let version = latest.version + 1
    var deviceKeys: [String: String] = [:]
    for d in await thief.account.ring?.devices ?? [] where present(latest.deviceKeys[d.id]) {
        deviceKeys[d.id] = try Rings.sealForDevice(backupKey, deviceId: d.id, publicKey: d.publicKey, userId, version)
    }
    let data = try Rings.sealRing(ring, backupKey, version)
    let signature = try Versions.sign(VersionContent(userId: userId, version: version, writer: local.deviceId, publicKey: latest.publicKey,
                                                     sealedKey: latest.sealedKey, deviceKeys: deviceKeys, data: data),
                                      try local.signingKey.signing)
    let fields = Versions.writeFields(backupKey, replacing: backupKey, userId)
    let write = KeyBackupWrite(expectedVersion: latest.version, publicKey: latest.publicKey, sealedKey: latest.sealedKey, deviceKeys: deviceKeys,
                               data: data, pastPublicKeys: [], writer: local.deviceId, signature: signature,
                               writeVerifier: fields.writeVerifier, writeProof: fields.writeProof)
    let taken = (try? await api.putKeyBackup(write, grant: nil)) != nil
    await thief.server.settle()
    return taken
}
