import FluxDM
import FluxProtocol
import XCTest

/// The DM keys in the Keychain (Shared/DMKeychain.swift), run inside the app with its entitlements:
/// the whole record in the app's own group and only a copy for reading in the group the extension
/// shares, the extension's store writing nothing, the move from the layout before, the wipe at
/// sign-out and on a new install, and the Argon2 cost pins.
final class KeychainStoreTests: XCTestCase {
    private let user = "keychain-test-user"

    override func setUp() {
        super.setUp()
        clear()
    }

    override func tearDown() {
        clear()
        UserDefaults.standard.set(true, forKey: "FluxDMKeysMoved")
        super.tearDown()
    }

    private func clear() {
        KeychainDMKeyStore.wipe()
        KeychainItems.delete(PhonePasswordMemory.pinService, nil, KeychainItems.app)
    }

    /// A record with every secret a phone keeps.
    private func record() -> LocalAccount {
        var account = LocalAccount.fresh(user)
        account.backupKey = Base64.encode(Data(repeating: 1, count: 32))
        account.sealedKey = "sealed"
        account.versionData = "data"
        account.previousBackupKeys = [Base64.encode(Data(repeating: 2, count: 32))]
        account.contacts = ["bob": ContactKey(keyId: "k", publicKey: "p", setUp: true, seenAt: "2026-12-06T12:00:00.000Z")]
        return account
    }

    private func decode(_ data: Data?) throws -> LocalAccount {
        try JSONDecoder().decode(LocalAccount.self, from: XCTUnwrap(data))
    }

    func testTheGroupsAreTwo() throws {
        let app = try XCTUnwrap(KeychainItems.app, "the app's own group is named")
        let shared = try XCTUnwrap(KeychainItems.shared, "the shared group is named")
        XCTAssertNotEqual(app, shared)
        XCTAssertTrue(app.hasSuffix("me.athion.flux.keys") && shared.hasSuffix("me.athion.flux"))
    }

    func testTheWholeRecordIsTheAppsAndTheExtensionGetsACopyForReading() throws {
        let account = record()
        try KeychainDMKeyStore().save(account)
        let whole = try decode(KeychainItems.read(KeychainDMKeyStore.service, user, KeychainItems.app))
        XCTAssertEqual(whole, account, "the app's group has the whole record")
        XCTAssertNil(KeychainItems.read(KeychainDMKeyStore.service, user, KeychainItems.shared), "the shared group hasn't")
        let copy = try decode(KeychainItems.read(KeychainDMKeyStore.readerService, user, KeychainItems.shared))
        XCTAssertEqual(copy, account.forReading())
        XCTAssertTrue(copy.signingKey.privateKey.isEmpty && copy.deviceKey.privateKey.isEmpty)
        XCTAssertNil(copy.backupKey)
        XCTAssertNil(copy.previousBackupKeys)
        XCTAssertEqual(try KeychainDMKeyStore().load(user), account)
        XCTAssertEqual(try KeychainDMKeyStore(role: .reader).load(user), copy)
    }

    func testTheExtensionsStoreWritesNothing() throws {
        let reader = KeychainDMKeyStore(role: .reader)
        XCTAssertThrowsError(try reader.save(record())) { XCTAssertTrue($0 is KeychainDMKeyStore.ReaderCantWrite) }
        XCTAssertThrowsError(try reader.saveLegacyIdentity(KeyPairJWK(publicKey: JWK(x: "x", y: "y"), privateKey: JWK(d: "d", x: "x", y: "y"))))
        XCTAssertFalse(reader.claimLegacyIdentity(user))
        XCTAssertNil(reader.legacyIdentity())
        XCTAssertNil(KeychainItems.read(KeychainDMKeyStore.service, user, KeychainItems.app))
        // A whole record where the copy goes (written by something that isn't the app) isn't read.
        try KeychainItems.write(JSONEncoder().encode(record()), KeychainDMKeyStore.readerService, user, KeychainItems.shared)
        XCTAssertNil(try reader.load(user))
    }

    func testTheLayoutBeforeMovesOnce() throws {
        // What a build before the split kept: the whole record and the vault epoch in the shared group.
        let account = record()
        try KeychainItems.write(JSONEncoder().encode(account), KeychainDMKeyStore.service, user, KeychainItems.shared)
        try KeychainItems.write(Data("4".utf8), KeychainDMKeyStore.service, "vault-epoch:\(user)", KeychainItems.shared)
        UserDefaults.standard.removeObject(forKey: "FluxDMKeysMoved")

        XCTAssertEqual(try KeychainDMKeyStore().load(user), account, "the app reads its record after the move")
        XCTAssertNil(KeychainItems.read(KeychainDMKeyStore.service, user, KeychainItems.shared), "nothing whole stays in the shared group")
        XCTAssertNil(KeychainItems.read(KeychainDMKeyStore.service, "vault-epoch:\(user)", KeychainItems.shared))
        XCTAssertEqual(PhonePasswordMemory().vaultEpochSeen(user), 4, "the vault epoch moved with it")
        XCTAssertEqual(try decode(KeychainItems.read(KeychainDMKeyStore.readerService, user, KeychainItems.shared)), account.forReading())
        XCTAssertTrue(UserDefaults.standard.bool(forKey: "FluxDMKeysMoved"))
    }

    func testSigningOutAndANewInstallLeaveNoKey() throws {
        try KeychainDMKeyStore().save(record())
        PhonePasswordMemory().pinKdf(.user(user), Password.issued)
        KeychainDMKeyStore.wipe()
        XCTAssertNil(KeychainItems.read(KeychainDMKeyStore.service, user, KeychainItems.app))
        XCTAssertNil(KeychainItems.read(KeychainDMKeyStore.readerService, user, KeychainItems.shared))
        XCTAssertEqual(PhonePasswordMemory().pinnedKdf(.user(user)), Password.issued, "signing out keeps the cost pins")

        try KeychainDMKeyStore().save(record())
        InstallCheck.clearLeftovers()
        XCTAssertNil(KeychainItems.read(KeychainDMKeyStore.service, user, KeychainItems.app))
        XCTAssertNil(KeychainItems.read(KeychainDMKeyStore.readerService, user, KeychainItems.shared))
        XCTAssertNil(PhonePasswordMemory().pinnedKdf(.user(user)), "a new install starts with nothing")
        XCTAssertNil(Keychain.load())
    }

    func testCostPinsOnlyRiseAndTheLayoutBeforesMoveIn() throws {
        let memory = PhonePasswordMemory()
        let weaker = Password.Kdf(alg: "argon2id", m: 65536, t: 3, p: 1)
        memory.pinKdf(.user(user), weaker)
        memory.pinKdf(.user(user), Password.issued)
        memory.pinKdf(.user(user), weaker)
        XCTAssertEqual(memory.pinnedKdf(.user(user)), Password.issued)
        XCTAssertNil(UserDefaults.standard.data(forKey: "flux-kdf:\(user)"), "not in the app's defaults")

        // A build before kept a login's pin in the app's defaults: it moves into the Keychain.
        UserDefaults.standard.set(try JSONEncoder().encode(Password.issued), forKey: "flux-kdf:tim@example.com")
        XCTAssertEqual(memory.pinnedKdf(.login(" Tim@Example.com")), Password.issued)
        XCTAssertNil(UserDefaults.standard.data(forKey: "flux-kdf:tim@example.com"))
        XCTAssertEqual(memory.pinnedKdf(.login("tim@example.com")), Password.issued)
    }

    func testTheVaultEpochNeverGoesBack() {
        let memory = PhonePasswordMemory()
        memory.sawVaultEpoch(user, 5)
        memory.sawVaultEpoch(user, 3)
        XCTAssertEqual(memory.vaultEpochSeen(user), 5)
    }
}
