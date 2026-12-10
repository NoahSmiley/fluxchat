import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

/// Rooms against a real server (ios/scripts/devstack.sh closes an empty room 3 seconds after it
/// empties, where production waits two minutes): a room leaves everyone's list the moment its
/// last person leaves, as on the desktop, and the server then deletes it, which every app hears,
/// whoever opened it and however its last person went, a phone killed mid-call included (its
/// seat waits 15 seconds for it to come back first).
extension LiveServerTests {
    @Test func aRoomGoesWithItsPeople() async throws {
        let suffix = String(UUID().uuidString.prefix(6)).lowercased()
        let kim = try await signIn("kim\(suffix)")
        let ana = try await signIn("ana\(suffix)")
        defer {
            kim.gateway.stop()
            ana.gateway.stop()
        }
        #expect(await eventually(5) { kim.gateway.isConnected && ana.gateway.isConnected })
        let community = try #require(kim.store.community)

        // Kim opens a room and joins its call; Ana sees it.
        let room = try await Management(chat: kim.store, service: kim.api).openRoom(connectedRoom: nil)
        #expect(kim.gateway.send(.voiceJoin(channelId: room.id)))
        #expect(await eventually(5) { ana.store.visibleRooms(connectedRoom: nil).contains { $0.id == room.id } })

        // Kim leaves: off both lists at once; then deleted, for both.
        #expect(kim.gateway.send(.voiceLeave(channelId: room.id)))
        #expect(await eventually(3) { ana.store.visibleRooms(connectedRoom: nil).isEmpty && kim.store.visibleRooms(connectedRoom: nil).isEmpty })
        #expect(ana.store.channel(room.id) != nil, "the server deletes it a moment later")
        #expect(await eventually(15) { ana.store.channel(room.id) == nil && kim.store.channel(room.id) == nil })
        #expect(try await ana.api.channels(serverId: community.id).allSatisfy { $0.id != room.id })

        // Ana's room, with Kim in it when Ana leaves; then Kim's app dies mid-call.
        let second = try await Management(chat: ana.store, service: ana.api).openRoom(connectedRoom: nil)
        #expect(ana.gateway.send(.voiceJoin(channelId: second.id)))
        #expect(await eventually(5) { kim.store.channel(second.id) != nil })
        #expect(kim.gateway.send(.voiceJoin(channelId: second.id)))
        #expect(await eventually(5) { (ana.store.voiceStates[second.id] ?? []).count == 2 })
        #expect(ana.gateway.send(.voiceLeave(channelId: second.id)))
        #expect(await eventually(5) { (ana.store.voiceStates[second.id] ?? []).map(\.userId) == [kim.store.me.id] })
        kim.gateway.stop()
        // Its seat waits for it to come back, then the room empties, closes and goes.
        #expect(await eventually(40) { ana.store.channel(second.id) == nil })
        #expect(ana.store.visibleRooms(connectedRoom: nil).isEmpty)
    }
}
