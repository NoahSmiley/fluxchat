import Testing
@testable import FluxChat
@testable import FluxProtocol

@Suite struct SoundEventTests {
    @Test func aJoinCarriesTheirOwnSound() {
        let join = ServerEvent.decode(#"{"type":"voice_join_leave","channelId":"r","userId":"u","username":"kim","action":"join","soundUrl":"/files/a1/hi.mp3"}"#)
        #expect(join == .voice(.joinLeave(channelId: "r", userId: "u", username: "kim", action: "join", soundUrl: "/files/a1/hi.mp3")))
        let plain = ServerEvent.decode(#"{"type":"voice_join_leave","channelId":"r","userId":"u","username":"kim","action":"leave"}"#)
        #expect(plain == .voice(.joinLeave(channelId: "r", userId: "u", username: "kim", action: "leave", soundUrl: nil)))
    }
}

@Suite struct SoundCueTests {
    @Test func theDesktopsTones() {
        #expect(SoundCue.join.tones.map(\.frequency) == [440, 587])
        #expect(SoundCue.leave.tones.map(\.frequency) == [587, 392])
        #expect(SoundCue.deafen.tones.map(\.at) == [0, 70])
        #expect(SoundCue.lock.tones.first?.wave == .square)
    }

    @Test func renderedTheirLengthAndNoLouderThanTheirVolume() {
        let rate = 44_100.0
        // join: the second tone starts at 80 ms and lasts 150 ms.
        let join = SoundCue.join.render(rate: rate)
        #expect(abs(Double(join.count) / rate - 0.23) < 0.002)
        #expect(join.map(abs).max()! <= 0.24)
        // Each tone fades to almost nothing by its end.
        let mute = SoundCue.mute.render(rate: rate)
        #expect(abs(mute[mute.count - 3]) < 0.001)
        // The chime's 0.08 holds, then falls to nothing at 0.15 s.
        let chime = SoundCue.message.render(rate: rate)
        #expect(abs(Double(chime.count) / rate - 0.16) < 0.002)
        #expect(chime[Int(0.14 * rate)...].allSatisfy { abs($0) <= 0.02 })
    }
}

@MainActor
@Suite struct ChimeTests {
    func store() async -> ChatStore {
        let store = ChatStore(me: User(id: "me", username: "noah"), service: FakeService(), gateway: FakeGateway())
        await store.load()
        return store
    }

    @Test func asTheDesktopDecides() async {
        let store = await store()
        // By default only mentions notify.
        #expect(!store.chimes(for: message("a", at: 1, in: "general", "hello")))
        #expect(store.chimes(for: message("b", at: 2, in: "general", "@noah lunch?")))
        #expect(store.chimes(for: message("c", at: 3, in: "builds", "@here deploy")))
        // Your own never.
        #expect(!store.chimes(for: message("d", at: 4, from: "me", in: "general", "@noah note to self")))
        // A muted category silences its channels.
        store.notificationSettings = store.notificationSettings.muting(.category("projects"), until: -1)
        #expect(!store.chimes(for: message("e", at: 5, in: "builds", "@noah")))
        // All messages, where set.
        store.notificationSettings = store.notificationSettings.setting(.channel("general"), level: "all")
        #expect(store.chimes(for: message("f", at: 6, in: "general", "hello")))
        // Do not disturb silences everything.
        store.myStatus = "dnd"
        #expect(!store.chimes(for: message("g", at: 7, in: "general", "@noah")))
    }

    @Test func aThreadChimesWhenItMentionsYou() async {
        let store = await store()
        store.handle(.threadCreated(ChatThread(id: "t1", serverId: "s", parentChannelId: "general", name: "plans", starterMessageId: nil,
                                                creatorId: "maya", createdAt: "2026-12-09T10:00:00Z", lastMessageAt: "2026-12-09T10:00:00Z")))
        store.notificationSettings = store.notificationSettings.setting(.channel("general"), level: "all")
        #expect(!store.chimes(for: message("a", at: 1, in: "t1", "anyone?")))
        #expect(store.chimes(for: message("b", at: 2, in: "t1", "@noah you?")))
    }
}

@MainActor
@Suite struct VisibleRoomsTests {
    @Test func onlyRoomsSomeoneIsInAndYours() async {
        let store = ChatStore(me: User(id: "me", username: "noah"), service: FakeService(channels: OpeningARoomTests.rooms), gateway: FakeGateway())
        await store.load()
        // Nobody anywhere: nothing to list, as on the desktop.
        #expect(store.visibleRooms(connectedRoom: nil).isEmpty)
        store.handle(.voiceState(channelId: "r2", participants: [VoiceParticipant(userId: "kai", username: "kai")]))
        #expect(store.visibleRooms(connectedRoom: nil).map(\.id) == ["r2"])
        // Yours shows before the server's list has you.
        #expect(Set(store.visibleRooms(connectedRoom: "r1").map(\.id)) == ["r1", "r2"])
        // Kai leaves: it goes at once, though the server deletes it later.
        store.handle(.voiceState(channelId: "r2", participants: []))
        #expect(store.visibleRooms(connectedRoom: nil).isEmpty)
        #expect(store.channel("r2") != nil)
        store.handle(ServerEvent.decode(#"{"type":"room_deleted","channelId":"r2","serverId":"s"}"#))
        #expect(store.channel("r2") == nil)
    }
}
