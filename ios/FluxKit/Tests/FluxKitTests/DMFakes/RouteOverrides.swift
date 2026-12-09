import Foundation
@testable import FluxDM
@testable import FluxProtocol

// The desktop's hostile-server tests (review*-poc.test.ts) replace `server.apiFor` with a Proxy
// that looks a route up in `overrides.get(userId)` on every call: a session handed out before an
// override is set takes it from then on, as one handed out after does. `install(on:)` does the same
// through FakeServer.wrapAPI; `set(userId) { session in PatchedAPI(session, route: ...) }` is the
// desktop's `overrides.set(userId, { route })`, the routes not given the session's own.

/// Routes answered otherwise for some users, looked up on every call.
final class RouteOverrides: @unchecked Sendable {
    typealias Patch = @Sendable (_ session: any DMKeysAPI) -> any DMKeysAPI

    private let lock = NSLock()
    private var patches: [String: Patch] = [:]

    /// `userId`'s routes from now on, on every session of theirs: what `patch` makes of the session.
    func set(_ userId: String, _ patch: @escaping Patch) {
        lock.withLock { patches[userId] = patch }
    }

    /// The routes `session` of `userId` answers with now.
    func routes(_ userId: String, _ session: any DMKeysAPI) -> any DMKeysAPI {
        let patch = lock.withLock { patches[userId] }
        return patch?(session) ?? session
    }

    /// Every session `server.apiFor` hands out from now on looks its routes up here on each call.
    func install(on server: FakeServer) {
        server.wrapAPI = { userId, honest in OverriddenSession(userId: userId, session: honest, overrides: self) }
    }
}

/// A session whose every call goes to the routes its user's overrides give at that moment.
struct OverriddenSession: DMKeysAPI {
    let userId: String
    let session: FakeSession
    let overrides: RouteOverrides

    private var now: any DMKeysAPI { overrides.routes(userId, session) }

    func setPublicKey(_ publicKey: String) async throws { try await now.setPublicKey(publicKey) }
    func getPublicKey(_ userId: String) async throws -> String? { try await now.getPublicKey(userId) }
    func getPublicKeys(_ userId: String) async throws -> PublicKeyHistory { try await now.getPublicKeys(userId) }
    func getKeyBackup(version: Int?) async throws -> KeyBackup? { try await now.getKeyBackup(version: version) }
    func listKeyBackups() async throws -> [KeyBackupVersion] { try await now.listKeyBackups() }
    func putKeyBackup(_ write: KeyBackupWrite, grant: String?) async throws -> KeyBackupWritten { try await now.putKeyBackup(write, grant: grant) }
    func touchDevice(_ deviceId: String, claim: DeviceClaim?) async throws { try await now.touchDevice(deviceId, claim: claim) }
    func listDevices() async throws -> [DeviceSeen] { try await now.listDevices() }
    func sessionHash() async throws -> String { try await now.sessionHash() }
    func shareKeys(_ dmChannelId: String, data: String) async throws { try await now.shareKeys(dmChannelId, data: data) }
    func getKeyShares(_ dmChannelId: String) async throws -> [KeyShare] { try await now.getKeyShares(dmChannelId) }
}
