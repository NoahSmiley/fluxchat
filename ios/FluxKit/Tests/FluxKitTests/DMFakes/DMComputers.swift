import CryptoKit
import Foundation
@testable import FluxDM
@testable import FluxProtocol

// Computers for tests that run several against one server (src/lib/dm-keys/__tests__/computers.ts):
// each has its own storage (as clearing the app's data, or a second computer, would), and runs
// either this app's DM keys or the 0.6.1 app's. The desktop's computer keeps an IndexedDB; this one
// a DMKeyStore, under the same name (`idb`).

/// A computer running this version of the app.
final class Computer: @unchecked Sendable {
    let server: FakeServer
    let name: String
    /// What this computer keeps (the desktop's IndexedDB): its own until clearData().
    var idb: any DMKeyStore = MemoryDMKeyStore()
    var account: DMKeyAccount!
    /// This computer's session with the server, from signing in.
    var api: (any DMKeysAPI)!
    private var disconnect: (@Sendable () -> Void)?

    init(_ server: FakeServer, _ name: String) {
        self.server = server
        self.name = name
    }

    /// Signs in and opens the gateway: the keys start, and the server's events reach them.
    @discardableResult
    func signIn(_ userId: String) async throws -> DMKeyAccount {
        disconnect?()
        api = server.apiFor(userId)
        let name = self.name
        account = DMKeyAccount(userId: userId, api: api, store: idb, device: { DeviceInfo(name: name, platform: "macOS", fingerprint: nil) })
        server.watch(account)
        goOnline()
        try await account.start()
        await server.settle()
        return account
    }

    /// The gateway connection is up: the server's events reach the keys.
    func goOnline() {
        let account = self.account!
        disconnect?()
        disconnect = server.connect(account.userId) { event in
            switch event {
            case .dmKeyBackupChanged(let version): try? await account.backupChanged(version)
            case .dmKeyChanged(let userId): await account.theirKeyChanged(userId)
            case .dmKeyShare: break
            }
        }
    }

    /// The gateway connection drops: events no longer arrive.
    func goOffline() {
        disconnect?()
        disconnect = nil
    }

    /// Waits until the keys' queued work is done (a write started in the background, as for a key of
    /// someone's just learned, which server.settle() can miss under load: it runs between the calls it
    /// waits for), and then the server's events. Before counting versions a step mustn't add.
    func idle() async {
        _ = try? await account.serial {}
        await server.settle()
    }

    /// The app's data is cleared: a fresh store, signed out.
    func clearData() {
        disconnect?()
        disconnect = nil
        idb = MemoryDMKeyStore()
    }

    func read(_ message: DirectMessage, _ otherUserId: String) async -> String {
        await account.decrypt(message.dmChannelId, otherUserId, SealedMessage(message))
    }

    /// Sends to `otherUserId` in `dmChannelId`: a note, to yourself (the server may refuse it: this throws).
    @discardableResult
    func send(_ dmChannelId: String, _ otherUserId: String, _ text: String) async throws -> DirectMessage {
        let sealed = try await account.encrypt(dmChannelId, otherUserId, text)
        let id = DMMessageCrypto.header(sealed)?.id
        if otherUserId == account.userId { return try server.sendNote(account.userId, dmChannelId, sealed, id) }
        return try server.sendDm(account.userId, dmChannelId, sealed, 1, id: id)
    }
}

/// `fresh` joins the account with the backup key `holder` holds, as a modified app handed that key
/// could: a stolen computer adding one of the thief's, which then writes itself in. (The app hands
/// no one the backup key: a new computer comes in with the password, DMKeyAccount.unlock.)
func joinWithBackupKey(_ fresh: Computer, _ holder: Computer) async throws {
    guard let held = await holder.account.local?.backupKey else { throw FakeError("The holder has no backup key") }
    let backupKey = try Base64.decode(held)
    let account = fresh.account!
    try await account.serial { try await account.joinWithBackupKeyNow(backupKey) }
    await fresh.server.settle()
}

/// An honest write of `c`'s keys under a new backup key, sealed with a new vault key, the account
/// key kept, through the account's own write path and every check it makes first (a server gone
/// back, versions it can't check, a removal lost). Until review 9, anchor() wrote this for any vault
/// key that didn't open the latest version; now it writes it only to move an account off a 0.7
/// recovery key (the app makes a new account key instead: rotateKey). Tests of the write path's
/// own checks use it as the ordinary write it is. True once written.
@discardableResult
func rewrite(_ c: Computer) async throws -> Bool {
    let account = c.account!
    let backupKey = Bytes.random(32)
    let sealedKey = try VaultSeal.seal(backupKey, newVaultKey(), account.userId)
    try await account.serial { try await account.rewriteNow(backupKey, sealedKey) }
    return true
}

/// The account's insides the two above use (the desktop's reach them through a cast).
extension DMKeyAccount {
    func joinWithBackupKeyNow(_ backupKey: Data) async throws {
        guard let latest = try await api.getKeyBackup(version: nil) else { throw FakeError("The account has no backup") }
        guard let ring = openWith(latest, backupKey) else { throw FakeError("That key doesn't open the account's backup") }
        let caught = try await catchUp(latest, Trusted(ring: ring, backupKey: backupKey, sealedKey: latest.sealedKey, version: latest.version,
                                                       data: latest.data), member: false, opened: latest)
        if caught.state == .excluded || caught.state == .gap { throw FakeError("The account's keys changed meanwhile") }
        try await joinFrom(caught)
    }

    func rewriteNow(_ backupKey: Data, _ sealedKey: String) async throws {
        try await write({ base, _ in Written(ring: self.mergeLocal(base.ring), backupKey: backupKey, sealedKey: sealedKey) })
    }
}

// MARK: - The 0.6.1 app (its src/lib/crypto.ts and src/stores/crypto.ts, as released)

/// A computer still on 0.6.1: one key per install, uploaded at every start, one derived key per DM
/// kept until the app restarts. Its install key is the store's legacy identity (the desktop's
/// `flux-crypto` database), which this version of the app takes in when it signs in on that store.
final class App06: @unchecked Sendable {
    let server: FakeServer
    let idb: any DMKeyStore
    let userId: String
    private var keyPair: KeyPairJWK?
    private var dmKeys: [String: SymmetricKey] = [:]

    init(_ server: FakeServer, _ idb: any DMKeyStore, _ userId: String) {
        self.server = server
        self.idb = idb
        self.userId = userId
    }

    /// The app starting (initialize() on its first gateway connection).
    func start() async throws {
        dmKeys.removeAll()
        if let stored = idb.legacyIdentity() {
            // Imported as the 0.6 app imports them: either failing fails the start.
            _ = try Keys.importPublic(stored.publicKey)
            _ = try Keys.importPrivate(stored.privateKey)
            keyPair = stored
        } else {
            let made = Keys.newPair()
            keyPair = made
            try idb.saveLegacyIdentity(made)
        }
        // btoa(JSON.stringify(exportKey("jwk", publicKey))): the exported JWK, members and all.
        let exported = Base64.encode(JSText.jwk(keyPair!.publicKey).utf8)
        try? await server.apiFor(userId).setPublicKey(exported)
        await server.settle()
    }

    private func dmKey(_ dmChannelId: String, _ otherUserId: String) async throws -> SymmetricKey? {
        if let cached = dmKeys[dmChannelId] { return cached }
        guard let publicKey = try await server.apiFor(userId).getPublicKey(otherUserId), let keyPair else { return nil }
        guard let jwk = Keys.parseWire(publicKey) else { throw FakeError("Not a key: \(publicKey)") }
        let key = try DMMessageCrypto.deriveKey(try Keys.importPrivate(keyPair.privateKey), try Keys.importPublic(jwk), dmChannelId: dmChannelId)
        dmKeys[dmChannelId] = key
        return key
    }

    func read(_ message: DirectMessage, _ otherUserId: String) async throws -> String {
        guard let key = try await dmKey(message.dmChannelId, otherUserId) else { return DMText.keyUnavailable }
        do {
            return try DMMessageCrypto.decrypt(message.ciphertext, key)
        } catch {
            return DMText.decryptionFailed
        }
    }

    /// Sends; the server stores it unless the account set up (then it drops it, and this throws).
    @discardableResult
    func send(_ dmChannelId: String, _ otherUserId: String, _ text: String) async throws -> DirectMessage {
        guard let sent = try await trySend(dmChannelId, otherUserId, text) else {
            throw FakeError("The server dropped it: the account set up, and a 0.6 app isn't one of its computers")
        }
        return sent
    }

    /// Sends: what the server stored, or nil if it dropped it (the account set up).
    func trySend(_ dmChannelId: String, _ otherUserId: String, _ text: String) async throws -> DirectMessage? {
        guard let key = try await dmKey(dmChannelId, otherUserId) else { throw FakeError("The other person has no key") }
        return try server.sendDm(userId, dmChannelId, try DMMessageCrypto.encrypt(text, key), 1, oldApp: true)
    }
}
