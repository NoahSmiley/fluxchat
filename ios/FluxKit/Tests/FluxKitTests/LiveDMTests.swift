import CryptoKit
import Foundation
import Testing
@testable import FluxChat
@testable import FluxDM
@testable import FluxProtocol

/// The DM suite's server: dmtest.sh's own stack, so its key backups don't crowd the dev stack's
/// other live suites (SQLite takes one writer at a time).
let liveDMServer = ProcessInfo.processInfo.environment["FLUX_DM_TEST_SERVER"].flatMap(URL.init(string:))

/// The phone's DM keys through a real Flux server (FLUX_DM_TEST_SERVER, a `test-` auth secret): set
/// up, messages both ways, notes to yourself across two phones of one account, a contact's key
/// changing and the safety code, a removed phone, and messages no key should open. Key changes are
/// approved with the server's test approval (`POST /api/auth/test-reauth`), and the vault key is
/// made here: the password's part runs in the app's interop test against the desktop
/// (ios/scripts/dmtest.sh).
@MainActor
@Suite(.serialized, .enabled(if: liveDMServer != nil, "set FLUX_DM_TEST_SERVER to run against a development server (ios/scripts/dmtest.sh does)"))
struct LiveDMTests {
    final class Memory: PasswordMemory, @unchecked Sendable {
        func vaultEpochSeen(_ userId: String) -> Int { 0 }
        func sawVaultEpoch(_ userId: String, _ epoch: Int) {}
        func pinnedKdf(_ login: String) -> Password.Kdf? { nil }
        func pinKdf(_ login: String, _ kdf: Password.Kdf) {}
        func forgetKdfPins() {}
    }

    /// One phone of one account: its session, gateway, keys and DMs.
    struct Phone {
        let user: User
        let api: APIClient
        let gateway: Gateway
        let keys: DMKeysModel
        let dms: DMStore
        var account: DMKeyAccount { keys.account }

        @MainActor func stop() { gateway.stop() }
    }

    func phone(_ name: String, store: DMKeyStore = MemoryDMKeyStore()) async throws -> Phone {
        let anonymous = APIClient(baseURL: liveDMServer!)
        // The previous test's last writes may still hold SQLite's write lock for a moment.
        var made: SignedIn?
        for attempt in 0..<5 where made == nil {
            do {
                made = try await anonymous.signInLocally(username: name)
            } catch where attempt < 4 {
                try await Task.sleep(for: .milliseconds(300))
            }
        }
        let signedIn = made!
        let api = anonymous.signedIn(as: signedIn.token)
        let gateway = Gateway(url: api.gatewayURL, token: signedIn.token)
        let keys = DMKeysModel(user: signedIn.user, api: api, memory: Memory()) { changed in
            DMKeyAccount(userId: signedIn.user.id, api: api, store: store,
                         device: { DeviceInfo(name: "Test phone", platform: "iOS", fingerprint: nil) }, changed: changed)
        }
        let dms = DMStore(me: signedIn.user, service: api, gateway: gateway, keys: keys)
        gateway.onEvent = { dms.handle($0) }
        gateway.onError = { message, nonce in dms.refused(message, nonce: nonce) }
        gateway.start()
        #expect(await eventually(5) { gateway.isConnected })
        await keys.initialize()
        return Phone(user: signedIn.user, api: api, gateway: gateway, keys: keys, dms: dms)
    }

    /// Sets the account up, as entering the password does on an account with no backup.
    func setUp(_ p: Phone, vaultKey: String = Base64.url(Data((0..<32).map { _ in UInt8.random(in: 0...255) }))) async throws -> String {
        #expect(p.keys.mode == .unset)
        let keyId = try await p.account.prepareSetup()
        let grant = try await p.api.testReauth(KeyChange(action: .setup, keyId: keyId))
        try await p.account.setUp(vaultKey: vaultKey, grant: grant)
        await p.keys.sync()
        #expect(p.keys.mode == .ready)
        return vaultKey
    }

    func names() -> (String, String) {
        let suffix = String(UUID().uuidString.prefix(6)).lowercased()
        return ("maya\(suffix)", "tim\(suffix)")
    }

    @Test func messagesGoBothWaysSealed() async throws {
        let (mayaName, timName) = names()
        let maya = try await phone(mayaName)
        let tim = try await phone(timName)
        defer { maya.stop(); tim.stop() }
        _ = try await setUp(maya)
        _ = try await setUp(tim)

        let dm = try #require(await tim.dms.openConversation(with: maya.user.id))
        await tim.dms.open(dm.id)
        await maya.dms.load()
        await maya.dms.open(dm.id)

        #expect(await tim.dms.send("Hello from the phone", to: dm.id))
        #expect(await eventually(5) { maya.dms.histories[dm.id]?.messages.contains { maya.dms.decrypted[$0.id] == "Hello from the phone" } == true })
        #expect(await maya.dms.send("And back", to: dm.id))
        #expect(await eventually(5) { tim.dms.histories[dm.id]?.messages.contains { tim.dms.decrypted[$0.id] == "And back" } == true })

        // What the server keeps is the sealed form only: v2, naming its id and keys.
        let page = try await tim.api.directMessages(in: dm.id, before: nil)
        for message in page.items {
            let header = try #require(DMMessageCrypto.header(message.ciphertext))
            #expect(header.id == message.id && header.setUp)
            #expect(!message.ciphertext.contains("Hello") && !message.ciphertext.contains("back"))
        }
        // The list shows the newest, decrypted here.
        await tim.dms.load()
        #expect(tim.dms.previews[dm.id]?.text == "And back")
    }

    @Test func notesToYourselfOnTwoPhonesOfOneAccount() async throws {
        let (_, timName) = names()
        let first = try await phone(timName)
        defer { first.stop() }
        let vault = try await setUp(first)
        let notes = try #require(await first.dms.openConversation(with: first.user.id))
        #expect(first.dms.isNotes(notes))
        await first.dms.open(notes.id)
        #expect(await first.dms.send("A note from the first phone", to: notes.id))
        #expect(await eventually(5) { first.dms.histories[notes.id]?.messages.contains { first.dms.decrypted[$0.id] == "A note from the first phone" } == true })

        // A second phone of the account is locked until the vault key unlocks it.
        let second = try await phone(timName)
        defer { second.stop() }
        #expect(second.keys.mode == .locked)
        let unlocked = try await second.account.unlock(vaultKey: vault)
        #expect(unlocked == .ok)
        await second.keys.sync()
        #expect(second.keys.mode == .ready)
        await second.dms.load()
        await second.dms.open(notes.id)
        #expect(await eventually(5) { second.dms.histories[notes.id]?.messages.contains { second.dms.decrypted[$0.id] == "A note from the first phone" } == true })
        #expect(await second.dms.send("And one from the second", to: notes.id))
        #expect(await eventually(5) { first.dms.histories[notes.id]?.messages.contains { first.dms.decrypted[$0.id] == "And one from the second" } == true })

        // The first phone took the second in, and announces it.
        try await first.account.start()
        await first.keys.sync()
        #expect(first.keys.snapshot.joined.contains { $0.id == second.keys.snapshot.deviceId })
        // A wrong vault key opens nothing.
        let third = try await phone(timName)
        defer { third.stop() }
        #expect(try await third.account.unlock(vaultKey: Base64.url(Data(repeating: 7, count: 32))) == .failed(.mismatch, replacedAt: nil))
        #expect(third.keys.mode == .locked)
    }

    @Test func aContactsKeyChangeWaitsForThePersonAndTheCodesMatch() async throws {
        let (mayaName, timName) = names()
        let maya = try await phone(mayaName)
        let tim = try await phone(timName)
        defer { maya.stop(); tim.stop() }
        _ = try await setUp(maya)
        _ = try await setUp(tim)
        let dm = try #require(await tim.dms.openConversation(with: maya.user.id))
        await tim.dms.open(dm.id)
        #expect(await tim.dms.send("before", to: dm.id))
        let before = try #require(await tim.keys.safetyCodeFor(maya.user.id))
        #expect(before.code == (await maya.keys.safetyCodeFor(tim.user.id))?.code)

        // Maya rotates (as after a password change): a new account key.
        let keyId = await maya.account.prepareKeyChange()
        let grant = try await maya.api.testReauth(KeyChange(action: .rotate, keyId: keyId))
        _ = try await maya.account.rotateKey(grant: grant)
        #expect(await eventually(5) { tim.keys.notices[maya.user.id]?.kind == .changed })
        #expect(await !tim.dms.send("held", to: dm.id))
        #expect(tim.dms.errors[dm.id] == DMKeyError.sendHeld.localizedDescription)

        let after = try #require(await tim.keys.safetyCodeFor(maya.user.id))
        #expect(after.code != before.code)
        #expect(after.code == (await maya.keys.safetyCodeFor(tim.user.id))?.code)
        #expect(await tim.keys.acknowledge(maya.user.id, keyId: after.keyId, verified: true))
        #expect(tim.keys.notices[maya.user.id] == nil)
        await maya.dms.load()
        await maya.dms.open(dm.id)
        #expect(await tim.dms.send("after", to: dm.id))
        #expect(await eventually(5) { maya.dms.histories[dm.id]?.messages.contains { maya.dms.decrypted[$0.id] == "after" } == true })
        // Her earlier message history still reads on her side (the ring keeps every key).
        #expect(maya.dms.histories[dm.id]?.messages.contains { maya.dms.decrypted[$0.id] == "before" } == true)
    }

    @Test func aRemovedPhoneOpensNothingWrittenAfter() async throws {
        let (mayaName, timName) = names()
        let maya = try await phone(mayaName)
        let tim = try await phone(timName)
        defer { maya.stop(); tim.stop() }
        _ = try await setUp(maya)
        let vault = try await setUp(tim)
        // Maya has met Tim's key before.
        let dm = try #require(await maya.dms.openConversation(with: tim.user.id))
        await maya.dms.open(dm.id)
        #expect(await maya.dms.send("before the removal", to: dm.id))
        let spare = try await phone(timName)
        defer { spare.stop() }
        #expect(try await spare.account.unlock(vaultKey: vault) == .ok)
        try await tim.account.start()
        await tim.keys.sync()
        let spareId = try #require(await spare.account.snapshot().deviceId)
        #expect(await tim.keys.devices().contains { $0.id == spareId })

        let keyId = await tim.account.prepareKeyChange()
        let grant = try await tim.api.testReauth(KeyChange(action: .remove, deviceId: spareId, keyId: keyId))
        _ = try await tim.account.removeDevice(spareId, grant: grant)
        #expect(await !tim.keys.devices().contains { $0.id == spareId })

        // Maya is told Tim's key changed; she accepts it, and writes.
        #expect(await eventually(5) { maya.keys.notices[tim.user.id]?.kind == .changed })
        let code = try #require(await maya.keys.safetyCodeFor(tim.user.id))
        #expect(await maya.keys.acknowledge(tim.user.id, keyId: code.keyId))
        #expect(await maya.dms.send("after the removal", to: dm.id))
        // Once the server has stored it (it comes back to her open conversation).
        #expect(await eventually(5) { maya.dms.histories[dm.id]?.messages.contains { maya.dms.decrypted[$0.id] == "after the removal" } == true })
        let sent = try #require(maya.dms.histories[dm.id]?.messages.first { maya.dms.decrypted[$0.id] == "after the removal" })
        // The removed phone's session is gone; its keys open nothing sealed since.
        let text = await spare.account.decrypt(dm.id, maya.user.id, SealedMessage(sent))
        #expect(text == DMText.decryptionFailed || text == DMText.keyUnavailable)
        // Tim's own phone reads it.
        #expect(await tim.account.decrypt(dm.id, maya.user.id, SealedMessage(sent)) == "after the removal")
    }

    @Test func whatNoKeyOpensFailsClosed() async throws {
        let (mayaName, timName) = names()
        let maya = try await phone(mayaName)
        let tim = try await phone(timName)
        defer { maya.stop(); tim.stop() }
        _ = try await setUp(maya)
        _ = try await setUp(tim)
        let dm = try #require(await maya.dms.openConversation(with: tim.user.id))
        await maya.dms.open(dm.id)
        #expect(await maya.dms.send("genuine", to: dm.id))
        #expect(await eventually(5) { maya.dms.histories[dm.id]?.messages.contains { maya.dms.decrypted[$0.id] == "genuine" } == true })
        let genuine = try #require(maya.dms.histories[dm.id]?.messages.first { maya.dms.decrypted[$0.id] == "genuine" })
        #expect(await tim.account.decrypt(dm.id, maya.user.id, SealedMessage(genuine)) == "genuine")

        // Sealed with a key that isn't Maya's, its header naming that key.
        let stranger = P256.KeyAgreement.PrivateKey()
        let strangerId = try Keys.keyId(Keys.exportPair(stranger).publicKey)
        let timKey = try #require(await tim.account.sendKey)
        let forgedKey = try DMMessageCrypto.deriveKey(stranger, timKey.publicKey, dmChannelId: dm.id)
        let id = DMMessageCrypto.newMessageId()
        let forged = try DMMessageCrypto.encryptV2("forged", forgedKey, MessageContext(dmChannelId: dm.id, senderId: maya.user.id),
                                                   MessageHeader(id: id, from: strangerId, to: timKey.id, setUp: true))
        let wrongKey = SealedMessage(id: id, senderId: maya.user.id, ciphertext: forged, createdAt: genuine.createdAt)
        #expect(await tim.account.decrypt(dm.id, maya.user.id, wrongKey) == DMText.decryptionFailed)

        // The genuine one, with a byte of its sealed text changed.
        var bytes = Array(genuine.ciphertext.utf8)
        let last = bytes.count - 3
        bytes[last] = bytes[last] == UInt8(ascii: "A") ? UInt8(ascii: "B") : UInt8(ascii: "A")
        let tampered = SealedMessage(id: genuine.id, senderId: maya.user.id, ciphertext: String(decoding: bytes, as: UTF8.self), createdAt: genuine.createdAt)
        #expect(await tim.account.decrypt(dm.id, maya.user.id, tampered) == DMText.decryptionFailed)

        // The genuine one shown again under another id.
        let copy = SealedMessage(id: DMMessageCrypto.newMessageId(), senderId: maya.user.id, ciphertext: genuine.ciphertext, createdAt: genuine.createdAt)
        #expect(await tim.account.decrypt(dm.id, maya.user.id, copy) == DMText.copied)
        // The genuine one passed off as Tim's own.
        let flipped = SealedMessage(id: genuine.id, senderId: tim.user.id, ciphertext: genuine.ciphertext, createdAt: genuine.createdAt)
        #expect(await tim.account.decrypt(dm.id, maya.user.id, flipped) == DMText.decryptionFailed)
        // A phone with no keys at all reads nothing.
        let locked = try await phone(timName)
        defer { locked.stop() }
        #expect(locked.keys.mode == .locked)
        #expect(await locked.account.decrypt(dm.id, maya.user.id, SealedMessage(genuine)) == DMText.keyUnavailable)
        #expect(await locked.dms.send("from a locked phone", to: dm.id) == false)
    }
}
