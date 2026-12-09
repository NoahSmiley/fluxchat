import Testing
@testable import FluxChat
@testable import FluxProtocol

/// The room rules, case for case as the desktop's (src/lib/__tests__/rooms.test.ts), then as the
/// chat state applies them, and opening a room.
@Suite struct RoomRulesTests {
    func room(_ id: String, _ userIds: [String], locked: Bool = false) -> RoomRules.Occupancy {
        RoomRules.Occupancy(id: id, name: "Room \(id)", isLocked: locked, userIds: userIds)
    }

    @Test func aRoomMayOpenWhenNobodyIsInOne() {
        #expect(RoomRules.block([], selfId: "me") == nil)
    }

    @Test func notWhileYouAreAlone() {
        #expect(RoomRules.block([room("1", ["me"])], selfId: "me") == .youAreAlone(roomId: "1", roomName: "Room 1"))
        // Even in a locked room.
        #expect(RoomRules.block([room("1", ["me"], locked: true)], selfId: "me") == .youAreAlone(roomId: "1", roomName: "Room 1"))
    }

    @Test func someoneSittingAloneIsJoinedInstead() {
        #expect(RoomRules.block([room("1", ["tim", "ana"]), room("2", ["kai"])], selfId: "me")
            == .someoneAlone(roomId: "2", roomName: "Room 2", userId: "kai"))
        // Unless their room is locked: they asked to be left alone.
        #expect(RoomRules.block([room("1", ["kai"], locked: true)], selfId: "me") == nil)
        // A room with company may be split off from.
        #expect(RoomRules.block([room("1", ["me", "tim"])], selfId: "me") == nil)
    }

    @Test func theLowestFreeNumber() {
        #expect(RoomRules.nextName(taken: []) == "Room 1")
        #expect(RoomRules.nextName(taken: ["Room 1", "Room 3"]) == "Room 2")
        #expect(RoomRules.nextName(taken: ["Room 2"]) == "Room 1")
    }

    @Test func theSentencesAreTheServers() {
        #expect(RoomRules.Block.youAreAlone(roomId: "1", roomName: "Den").sentence
            == "You're already alone in Den. Invite someone in, or leave it first.")
        #expect(RoomRules.Block.someoneAlone(roomId: "1", roomName: "Den", userId: "k").sentence
            == "Someone is alone in Den. Join them instead of opening a new room.")
    }
}

@MainActor
@Suite struct OpeningARoomTests {
    func store(_ channels: [Channel]) async -> (ChatStore, FakeManagement, Management) {
        let store = ChatStore(me: User(id: "me", username: "noah"), service: FakeService(channels: channels), gateway: FakeGateway())
        await store.load()
        let service = FakeManagement()
        return (store, service, Management(chat: store, service: service))
    }

    static let rooms = [
        Channel(id: "general", serverId: "s", name: "general", type: .text),
        Channel(id: "r1", serverId: "s", name: "Room 1", type: .voice, isRoom: true),
        Channel(id: "r2", serverId: "s", name: "Room 2", type: .voice, isRoom: true),
        Channel(id: "lounge", serverId: "s", name: "Lounge", type: .voice),
    ]

    @Test func whoIsInEachRoomDecides() async {
        let (store, _, _) = await store(Self.rooms)
        #expect(store.openRoomBlock(connectedRoom: nil) == nil)
        // Kai alone in the lounge (a voice channel counts, as on the desktop).
        store.handle(.voiceState(channelId: "lounge", participants: [VoiceParticipant(userId: "kai", username: "kai")]))
        #expect(store.openRoomBlock(connectedRoom: nil) == .someoneAlone(roomId: "lounge", roomName: "Lounge", userId: "kai"))
        // You join him: company, so a room may open.
        store.handle(.voiceState(channelId: "lounge", participants: [VoiceParticipant(userId: "kai", username: "kai"),
                                                                     VoiceParticipant(userId: "me", username: "noah")]))
        #expect(store.openRoomBlock(connectedRoom: "lounge") == nil)
        store.handle(.voiceState(channelId: "lounge", participants: []))
        // Your call counts you in its room before the server's list does.
        #expect(store.openRoomBlock(connectedRoom: "r1") == .youAreAlone(roomId: "r1", roomName: "Room 1"))
    }

    @Test func aNewRoomTakesTheFirstNameNotInUse() async {
        let (store, _, _) = await store(Self.rooms)
        // Empty rooms are closing: their names are free.
        #expect(store.nextRoomName(connectedRoom: nil) == "Room 1")
        store.handle(.voiceState(channelId: "r1", participants: [VoiceParticipant(userId: "a", username: "a"),
                                                                 VoiceParticipant(userId: "b", username: "b")]))
        #expect(store.nextRoomName(connectedRoom: nil) == "Room 2")
        #expect(store.nextRoomName(connectedRoom: "r2") == "Room 3")
    }

    @Test func openingListsItAtOnceAndARefusalSaysWhy() async throws {
        let (store, service, manage) = await store(Self.rooms)
        let room = try await manage.openRoom(connectedRoom: nil)
        #expect(room.name == "Room 1")
        #expect(service.calls == ["room Room 1"])
        #expect(store.rooms.contains { $0.id == room.id })

        // While someone sits alone, it isn't asked for.
        store.handle(.voiceState(channelId: "r2", participants: [VoiceParticipant(userId: "kai", username: "kai")]))
        await #expect(throws: ManagementError("Someone is alone in Room 2. Join them instead of opening a new room.")) {
            try await manage.openRoom(connectedRoom: nil)
        }
        #expect(service.calls.count == 1)

        // The server's refusal, in its words.
        store.handle(.voiceState(channelId: "r2", participants: []))
        service.refusing = APIError(status: 409, message: "Someone is alone in Den. Join them instead of opening a new room.")
        await #expect(throws: ManagementError("Someone is alone in Den. Join them instead of opening a new room.")) {
            try await manage.openRoom(connectedRoom: nil)
        }
    }
}
