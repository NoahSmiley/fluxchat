import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

/// Unread and mentions as the server keeps them, so reading on one device clears the others; what
/// was missed while the socket was down; and what the notification settings say.
@MainActor
@Suite struct ReadStateTests {
    func loaded(_ service: FakeService, _ gateway: FakeGateway) async -> ChatStore {
        let store = ChatStore(me: User(id: "me", username: "noah"), service: service, gateway: gateway)
        await store.load()
        return store
    }

    @Test func aMessageElsewhereIsUnreadAndMentionsAreCounted() async {
        let service = FakeService()
        service.states = [ReadState(channelId: "builds", unread: true, mentions: 2)]
        let store = await loaded(service, FakeGateway())
        #expect(store.readState("builds").mentions == 2)
        store.handle(.message(message("m1", at: 1, in: "general", "hi")))
        #expect(store.readState("general").unread)
        #expect(store.readState("general").mentions == 0)
        store.handle(.message(message("m2", at: 2, in: "general", "@noah look")))
        #expect(store.readState("general").mentions == 1)
        // Your own messages count for nothing.
        store.handle(.message(message("m3", at: 3, from: "me", in: "builds", "@noah note to self")))
        #expect(store.readState("builds").mentions == 2)
    }

    @Test func openingAChannelReadsItAndTellsTheServer() async {
        let service = FakeService()
        let gateway = FakeGateway()
        service.setPages("general", [MessagesPage(items: [message("m1", at: 1), message("m2", at: 2)], cursor: nil, hasMore: false)])
        let store = await loaded(service, gateway)
        store.handle(.message(message("m0", at: 0, in: "general", "earlier")))
        #expect(store.readState("general").unread)
        await store.open("general")
        #expect(!store.readState("general").unread)
        #expect(gateway.sent.contains(.ack(channelId: "general", messageId: "m2")))
        // A message that comes while it is open is read at once, and acknowledged once.
        store.handle(.message(message("m4", at: 4)))
        store.markRead("general")
        #expect(gateway.sent.filter { $0 == .ack(channelId: "general", messageId: "m4") }.count == 1)
        #expect(!store.readState("general").unread)
        // Read on another device: the server says so.
        store.handle(.message(message("b1", at: 5, in: "builds", "x")))
        store.handle(.readState(channelId: "builds", lastReadAt: nil, lastReadMessageId: "b1"))
        #expect(!store.readState("builds").unread)
    }

    @Test func reconnectingCatchesUpFromTheNewestMessage() async {
        let service = FakeService()
        let gateway = FakeGateway()
        service.setPages("general", [MessagesPage(items: [message("m1", at: 1), message("m2", at: 2)], cursor: nil, hasMore: false)])
        let store = await loaded(service, gateway)
        await store.open("general")
        // The server takes the newest message's time, and a page's cursor is the next.
        let at = { (second: Int) in message("x", at: second).createdAt }
        service.after = [
            at(2): MessagesPage(items: [message("m3", at: 3), message("m4", at: 4)], cursor: at(4), hasMore: true),
            at(4): MessagesPage(items: [message("m5", at: 5)], cursor: at(5), hasMore: false),
        ]
        store.gatewayConnected()
        #expect(await eventually(2) { store.histories["general"]?.messages.last?.id == "m5" })
        #expect(store.histories["general"]?.messages.map(\.id) == ["m1", "m2", "m3", "m4", "m5"])
        #expect(service.askedAfter == [at(2), at(4)])
        #expect(gateway.sent.contains(.ack(channelId: "general", messageId: "m5")))
    }

    @Test func settingsSayWhatIsMutedAndWhatNotifies() {
        var settings = NotificationSettings.defaults
        settings.mutedChannels = ["a": -1, "b": 1000, "c": 4_102_444_800_000]
        settings.mutedCategories = ["cat": -1]
        settings.channelSettings = ["x": "default", "y": "all"]
        settings.categorySettings = ["cat": "none"]
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        #expect(settings.isMuted(channel: "a", category: nil, now: now))
        #expect(!settings.isMuted(channel: "b", category: nil, now: now))
        #expect(settings.isMuted(channel: "c", category: nil, now: now))
        #expect(settings.isMuted(channel: "d", category: "cat", now: now))
        #expect(settings.level(channel: "x", category: "cat") == "none")
        #expect(settings.level(channel: "y", category: "cat") == "all")
        #expect(settings.level(channel: "z", category: nil) == "only_mentions")
    }
}

/// Read state, settings and catch-up against a real server: what one device reads, the server
/// keeps for every device.
extension LiveServerTests {
    @Test func readingOnOneDeviceClearsTheOthers() async throws {
        let suffix = String(UUID().uuidString.prefix(6)).lowercased()
        let maya = try await signIn("maya\(suffix)")
        let tim = try await signIn("tim\(suffix)")
        defer {
            maya.gateway.stop()
            tim.gateway.stop()
        }
        #expect(await eventually(5) { maya.gateway.isConnected && tim.gateway.isConnected })
        let general = try #require(maya.store.channels.first { $0.name == "general" })
        await maya.store.open(general.id)

        // Tim isn't looking: the message is unread for him, and it mentions him.
        #expect(maya.store.send("@tim\(suffix) the build is green", to: general.id))
        #expect(await eventually(5) { tim.store.readState(general.id).unread && tim.store.readState(general.id).mentions == 1 })
        let onServer = try await tim.api.readStates().first { $0.channelId == general.id }
        #expect(onServer?.unread == true && onServer?.mentions == 1)

        // He opens it: read here, and on the server, so on his other devices.
        await tim.store.open(general.id)
        #expect(!tim.store.readState(general.id).unread)
        var cleared = false
        for _ in 0..<50 where !cleared {
            cleared = try await tim.api.readStates().first { $0.channelId == general.id }?.unread == false
            if !cleared { try await Task.sleep(for: .milliseconds(100)) }
        }
        #expect(cleared)

        // His settings, saved from here, read back.
        var settings = tim.store.notificationSettings
        settings.mutedChannels[general.id] = -1
        await tim.store.setNotificationSettings(settings)
        let stored = try await tim.api.notificationSettings()
        #expect(stored.stored && stored.settings.mutedChannels[general.id] == -1)

        // What came after a message, for catching up.
        let last = try #require(tim.store.histories[general.id]?.messages.last)
        #expect(maya.store.send("one more \(suffix)", to: general.id))
        var after: [String] = []
        for _ in 0..<50 where after.isEmpty {
            after = try await tim.api.messages(channelId: general.id, after: last.createdAt).items.map(\.content)
            if after.isEmpty { try await Task.sleep(for: .milliseconds(100)) }
        }
        #expect(after == ["one more \(suffix)"])
    }
}
