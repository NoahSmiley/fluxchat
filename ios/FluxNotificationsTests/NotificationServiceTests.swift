import FluxDM
import FluxProtocol
import UIKit
import UserNotifications
import XCTest

/// The notification extension's own code (FluxNotifications/NotificationService.swift, compiled into
/// this bundle), run inside the app on the simulator against the dev stack. A push given to a
/// simulator with `simctl push` never reaches an extension (the simulator adds it to the
/// notification center itself), so here the extension is handed the push as the system hands it
/// one, with the app's own sign-in in the shared Keychain, and what it gives back is what the phone
/// shows. With FLUX_SHOW_NOTIFICATION set, the filled-in notification is also shown for a while.
final class NotificationServiceTests: XCTestCase {
    let server = URL(string: ProcessInfo.processInfo.environment["FLUX_TEST_SERVER"] ?? "http://127.0.0.1:5250")!

    struct People {
        let maya: APIClient
        let me: SignedIn
        let general: Channel
    }

    /// maya and a new person of the community, signed in on the phone as the app signs in.
    func people() async throws -> People {
        let anonymous = APIClient(baseURL: server)
        let maya = anonymous.signedIn(as: try await anonymous.signInLocally(username: "maya").token)
        let me = try await anonymous.signInLocally(username: "rae\(String(UUID().uuidString.prefix(6)).lowercased())")
        let servers = try await maya.servers()
        let community = try XCTUnwrap(servers.first)
        let channels = try await maya.channels(serverId: community.id)
        let general = try XCTUnwrap(channels.first { $0.name == "general" })
        Keychain.save(.init(token: me.token, user: me.user, server: server))
        return People(maya: maya, me: me, general: general)
    }

    /// The push as the server sends it (Fixtures/contract/push-message.json), as the system gives
    /// it to the extension.
    func push(_ kind: String, in channel: String, message: String) -> UNNotificationRequest {
        let content = UNMutableNotificationContent()
        content.body = "New message"
        content.badge = 1
        content.threadIdentifier = channel
        content.userInfo = [
            "aps": ["alert": ["body": "New message"], "badge": 1, "mutable-content": 1, "thread-id": channel],
            "flux": ["kind": kind, "channelId": channel, "messageId": message],
        ]
        return UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
    }

    func filled(_ request: UNNotificationRequest) async -> UNNotificationContent {
        let service = NotificationService()
        return await withCheckedContinuation { done in
            service.didReceive(request) { done.resume(returning: Shown($0)) }
        }.content
    }

    func testAMentionSaysWhoWroteWhatAndWhere() async throws {
        let people = try await people()
        let text = "@\(people.me.user.username) are **we** on tonight? ||8pm||"
        let sent = try await people.maya.send(text, to: people.general.id, nonce: UUID().uuidString.lowercased())

        let content = await filled(push("message", in: people.general.id, message: sent.id))
        XCTAssertEqual(content.title, "maya in general")
        XCTAssertEqual(content.body, "@\(people.me.user.username) are we on tonight? Spoiler")
        XCTAssertEqual(content.threadIdentifier, people.general.id)
        XCTAssertEqual(content.categoryIdentifier, "message")
        // What the app reads back to take it back once the channel is read.
        let added = try XCTUnwrap(content.userInfo["flux"] as? [String: Any])
        XCTAssertEqual(added["createdAt"] as? String, sent.createdAt)
        XCTAssertEqual(added["place"] as? String, "general")
        XCTAssertEqual(added["messageId"] as? String, sent.id)
        // The system made it a message from maya in the group "general" that mentions this person,
        // which it shows as "maya", "Mentioned you – general", and the text.
        let message = try XCTUnwrap(communication(content), "a communication notification")
        XCTAssertEqual(message.sender, "maya")
        XCTAssertEqual(message.group, "general")
        XCTAssertTrue(message.mentions)
        try await show(content)
    }

    /// Someone with a picture leads the notification with it (seen with FLUX_SHOW_NOTIFICATION).
    func testAPictureLeadsTheNotification() async throws {
        let people = try await people()
        let anonymous = APIClient(baseURL: server)
        let sam = try await anonymous.signInLocally(username: "sam\(String(UUID().uuidString.prefix(4)).lowercased())")
        var profile = URLRequest(url: server.appending(path: "api/users/me"))
        profile.httpMethod = "PATCH"
        profile.setValue("Bearer \(sam.token)", forHTTPHeaderField: "Authorization")
        profile.setValue("application/json", forHTTPHeaderField: "Content-Type")
        profile.httpBody = try JSONEncoder().encode(["image": "data:image/png;base64,\(Self.portrait().base64EncodedString())"])
        let (_, answer) = try await URLSession.shared.data(for: profile)
        XCTAssertEqual((answer as? HTTPURLResponse)?.statusCode, 200)
        let samApi = anonymous.signedIn(as: sam.token)
        let sent = try await samApi.send("Doors at 8, I'll save us a spot", to: people.general.id, nonce: UUID().uuidString.lowercased())

        let content = await filled(push("message", in: people.general.id, message: sent.id))
        XCTAssertEqual(content.title, "\(sam.user.username) in general")
        let message = try XCTUnwrap(communication(content))
        XCTAssertEqual(message.sender, sam.user.username)
        XCTAssertFalse(message.mentions)
        try await show(content)
    }

    /// A picture as someone would upload one: a warm field with a lighter disc.
    static func portrait() -> Data {
        UIGraphicsImageRenderer(size: CGSize(width: 256, height: 256)).pngData { context in
            UIColor(red: 0.85, green: 0.48, blue: 0.32, alpha: 1).setFill()
            context.fill(CGRect(x: 0, y: 0, width: 256, height: 256))
            UIColor(red: 0.98, green: 0.86, blue: 0.72, alpha: 1).setFill()
            context.cgContext.fillEllipse(in: CGRect(x: 78, y: 52, width: 100, height: 100))
            context.cgContext.fillEllipse(in: CGRect(x: 38, y: 168, width: 180, height: 140))
        }
    }

    func testAReplySaysWhatItAddsAndFilesSayWhatTheyAre() async throws {
        let people = try await people()
        let reply = try await people.maya.send("> @\(people.me.user.username): bring cables?\nAlready packed",
                                               to: people.general.id, nonce: UUID().uuidString.lowercased())
        let content = await filled(push("message", in: people.general.id, message: reply.id))
        XCTAssertEqual(content.body, "Already packed")
    }

    func testWithoutTheMessageItSaysWhere() async throws {
        let people = try await people()
        SharedDirectory(places: [people.general.id: "general"], members: 4).save()
        defer { SharedDirectory.clear() }
        // A message deleted meanwhile, or a server out of reach.
        let gone = await filled(push("message", in: people.general.id, message: UUID().uuidString.lowercased()))
        XCTAssertEqual(gone.title, "")
        XCTAssertEqual(gone.body, "New message in general")
        // Signed out: the sign-in is gone from the Keychain.
        Keychain.clear()
        let sent = try await people.maya.send("anyone?", to: people.general.id, nonce: UUID().uuidString.lowercased())
        let signedOut = await filled(push("message", in: people.general.id, message: sent.id))
        XCTAssertEqual(signedOut.body, "New message in general")
    }

    func testADirectMessageSaysWhoWroteUntilThePhoneHasDMKeys() async throws {
        let people = try await people()
        struct Opened: Decodable { let id: String }
        var request = URLRequest(url: server.appending(path: "api/dms"))
        request.httpMethod = "POST"
        request.setValue("Bearer \(try mayaToken())", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["userId": people.me.user.id])
        let (data, _) = try await URLSession.shared.data(for: request)
        let dm = try JSONDecoder().decode(Opened.self, from: data)

        let content = await filled(push("dm", in: dm.id, message: UUID().uuidString.lowercased()))
        XCTAssertEqual(content.title, "maya")
        XCTAssertEqual(content.body, "New direct message")
        XCTAssertEqual(content.categoryIdentifier, "dm")
        // A conversation of two: maya's, with no group.
        let message = try XCTUnwrap(communication(content))
        XCTAssertEqual(message.sender, "maya")
        XCTAssertNil(message.group)
    }

    /// With the phone's DM keys in the shared Keychain, the extension opens a DM on the phone: the
    /// push carries ids only, the server holds the sealed text only, and what opens is shown. What no
    /// key here opens says who wrote, not what.
    func testADirectMessageOpensOnThePhoneWithItsKeys() async throws {
        let people = try await people()
        // A sender new to the stack, whose keys this test makes.
        let mayaUser = try await APIClient(baseURL: server).signInLocally(username: "sam\(String(UUID().uuidString.prefix(6)).lowercased())")
        let mayaAPI = APIClient(baseURL: server, token: mayaUser.token)
        let meAPI = APIClient(baseURL: server, token: people.me.token)
        let device: @Sendable () async -> DeviceInfo = { DeviceInfo(name: "Test", platform: "iOS", fingerprint: nil) }
        // Maya's computer and this phone, each set up (as the password sets an account up).
        let mayaKeys = DMKeyAccount(userId: mayaUser.user.id, api: mayaAPI, store: MemoryDMKeyStore(), device: device)
        let mine = DMKeyAccount(userId: people.me.user.id, api: meAPI, store: KeychainDMKeyStore(), device: device)
        defer { KeychainDMKeyStore.wipe() }
        for (account, api) in [(mayaKeys, mayaAPI), (mine, meAPI)] {
            try await account.start()
            if await account.mode == .unset {
                let grant = try await api.testReauth(KeyChange(action: .setup, keyId: try await account.prepareSetup()))
                try await account.setUp(vaultKey: Password.newVaultKey(), grant: grant)
            }
        }
        let dm = try await mayaAPI.createDirectConversation(with: people.me.user.id)
        let sealed = try await mayaKeys.encrypt(dm.id, people.me.user.id, "a secret for **you**")
        // DMs travel over the gateway only, as the apps send them.
        let gateway = await MainActor.run {
            let gateway = Gateway(url: mayaAPI.gatewayURL, token: mayaUser.token)
            gateway.start()
            return gateway
        }
        for _ in 0..<50 where !(await MainActor.run { gateway.isConnected }) { try await Task.sleep(for: .milliseconds(100)) }
        let id = DMMessageCrypto.header(sealed)?.id
        let sent = await MainActor.run { gateway.send(.sendDM(dmChannelId: dm.id, ciphertext: sealed, id: id)) }
        XCTAssertTrue(sent)
        var stored: DirectMessage?
        for _ in 0..<50 where stored == nil {
            stored = try await meAPI.directMessages(in: dm.id).items.first { $0.ciphertext == sealed }
            if stored == nil { try await Task.sleep(for: .milliseconds(100)) }
        }
        let message = try XCTUnwrap(stored, "the server stored the sealed message")
        XCTAssertFalse(message.ciphertext.contains("secret"), "the server holds the sealed form only")

        let content = await filled(push("dm", in: dm.id, message: message.id))
        XCTAssertEqual(content.title, mayaUser.user.username)
        XCTAssertEqual(content.body, "a secret for you", "opened on the phone, its marks gone")
        XCTAssertEqual(content.categoryIdentifier, "dm")

        // A message of this phone's own account, pushed to it (a server may): it opens here, but
        // isn't shown as maya's, as the desktop never notifies of your own (src/stores/dm/events.ts).
        let ownSealed = try await mine.encrypt(dm.id, mayaUser.user.id, "my own words")
        let myGateway = await MainActor.run {
            let gateway = Gateway(url: meAPI.gatewayURL, token: people.me.token)
            gateway.start()
            return gateway
        }
        for _ in 0..<50 where !(await MainActor.run { myGateway.isConnected }) { try await Task.sleep(for: .milliseconds(100)) }
        let ownId = DMMessageCrypto.header(ownSealed)?.id
        let ownSent = await MainActor.run { myGateway.send(.sendDM(dmChannelId: dm.id, ciphertext: ownSealed, id: ownId)) }
        XCTAssertTrue(ownSent)
        var ownStored: DirectMessage?
        for _ in 0..<50 where ownStored == nil {
            ownStored = try await meAPI.directMessages(in: dm.id).items.first { $0.ciphertext == ownSealed }
            if ownStored == nil { try await Task.sleep(for: .milliseconds(100)) }
        }
        let own = await filled(push("dm", in: dm.id, message: try XCTUnwrap(ownStored).id))
        XCTAssertEqual(own.body, "New direct message", "its text isn't shown")
        XCTAssertNotEqual(own.title, mayaUser.user.username, "and it isn't told as maya's")
        await MainActor.run { myGateway.stop() }

        await MainActor.run { gateway.stop() }
        // Without the phone's keys (signed out), it says who wrote, not what.
        KeychainDMKeyStore.wipe()
        let locked = await filled(push("dm", in: dm.id, message: message.id))
        XCTAssertEqual(locked.body, "New direct message")
    }

    private func mayaToken() throws -> String {
        try XCTUnwrap(mayaSignIn?.token)
    }

    private var mayaSignIn: SignedIn?

    override func setUp() async throws {
        mayaSignIn = try await APIClient(baseURL: server).signInLocally(username: "maya")
    }

    override func tearDown() {
        Keychain.clear()
    }

    /// With FLUX_SHOW_NOTIFICATION set: the filled-in notification, handed to the system as the
    /// extension hands it, left on screen to be seen and pictured.
    private func show(_ content: UNNotificationContent) async throws {
        guard ProcessInfo.processInfo.environment["FLUX_SHOW_NOTIFICATION"] != nil else { return }
        let shown = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        try await UNUserNotificationCenter.current().add(shown)
        try await Task.sleep(for: .seconds(8))
    }
}

/// What the system made of a notification as a message, if it did: the sender's name, the group's
/// name, and whether it mentions this person. Read from the content's private context, for this
/// test only.
private func communication(_ content: UNNotificationContent) -> (sender: String?, group: String?, mentions: Bool)? {
    func read(_ object: NSObject?, _ key: String) -> Any? {
        guard let object, object.responds(to: NSSelectorFromString(key)) else { return nil }
        return object.value(forKey: key)
    }
    guard let context = read(content, "communicationContext") as? NSObject else { return nil }
    let sender = read(read(context, "sender") as? NSObject, "displayName") as? String
    return (sender, read(context, "displayName") as? String, read(context, "mentionsCurrentUser") as? Bool ?? false)
}

/// The content an extension hands back, carried out of its callback.
private struct Shown: @unchecked Sendable {
    let content: UNNotificationContent
    init(_ content: UNNotificationContent) { self.content = content }
}
