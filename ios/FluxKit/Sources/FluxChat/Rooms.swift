import FluxProtocol

/// The room rules as the apps apply them (src/lib/rooms.ts); the server enforces the same ones
/// (crates/server/src/rooms.rs), and docs/ROOMS.md says them in plain words.
public enum RoomRules {
    /// A room as the rules see it: who is in it and whether it's locked.
    public struct Occupancy: Equatable, Sendable {
        public let id: String
        public let name: String
        public let isLocked: Bool
        public let userIds: [String]

        public init(id: String, name: String, isLocked: Bool, userIds: [String]) {
            self.id = id
            self.name = name
            self.isLocked = isLocked
            self.userIds = userIds
        }
    }

    /// Why a new room can't be opened right now.
    public enum Block: Equatable, Sendable {
        /// You're alone in a room already; a new one would only move you.
        case youAreAlone(roomId: String, roomName: String)
        /// Someone is alone in an unlocked room; join them instead.
        case someoneAlone(roomId: String, roomName: String, userId: String)

        /// As the server says it when it refuses.
        public var sentence: String {
            switch self {
            case .youAreAlone(_, let name): "You're already alone in \(name). Invite someone in, or leave it first."
            case .someoneAlone(_, let name, _): "Someone is alone in \(name). Join them instead of opening a new room."
            }
        }
    }

    /// Whether `selfId` may open a new room. Nobody opens a room while someone sits alone in one
    /// (you included), so people gather instead of scattering into one-person rooms. Someone
    /// alone in a locked room asked to be left alone, so they don't count.
    public static func block(_ rooms: [Occupancy], selfId: String) -> Block? {
        let solo = rooms.filter { $0.userIds.count == 1 }
        if let mine = solo.first(where: { $0.userIds[0] == selfId }) {
            return .youAreAlone(roomId: mine.id, roomName: mine.name)
        }
        if let theirs = solo.first(where: { !$0.isLocked }) {
            return .someoneAlone(roomId: theirs.id, roomName: theirs.name, userId: theirs.userIds[0])
        }
        return nil
    }

    /// "Room n" with the lowest n no listed room already uses.
    public static func nextName(taken: some Sequence<String>) -> String {
        let taken = Set(taken)
        var n = 1
        while taken.contains("Room \(n)") { n += 1 }
        return "Room \(n)"
    }
}

extension ChatStore {
    /// The community's voice channels and rooms with who is in each, as the rules see them; you
    /// count as in the room your call is in (`connectedRoom`), as the desktop counts you.
    public func roomOccupancy(connectedRoom: String?) -> [RoomRules.Occupancy] {
        channels.filter { $0.type == .voice }.map { channel in
            var userIds = (voiceStates[channel.id] ?? []).map(\.userId)
            if channel.id == connectedRoom, !userIds.contains(me.id) { userIds.append(me.id) }
            return RoomRules.Occupancy(id: channel.id, name: channel.name, isLocked: channel.isLocked, userIds: userIds)
        }
    }

    /// The rooms and voice channels as the desktop lists them (JoinVoiceSection.tsx): the ones
    /// someone is in, and the one your call is in. An empty room is closing: the server deletes it
    /// once it has stayed empty a while (`room_deleted`), and until then nobody sees it.
    public func visibleRooms(connectedRoom: String?) -> [Channel] {
        rooms.filter { !(voiceStates[$0.id] ?? []).isEmpty || $0.id == connectedRoom }
    }

    /// Why you can't open a room now, or nil when you can.
    public func openRoomBlock(connectedRoom: String?) -> RoomRules.Block? {
        RoomRules.block(roomOccupancy(connectedRoom: connectedRoom), selfId: me.id)
    }

    /// The name a new room takes: the first "Room n" no room in use has (the desktop's createRoom).
    public func nextRoomName(connectedRoom: String?) -> String {
        RoomRules.nextName(taken: channels.filter { channel in
            channel.isRoom && (!(voiceStates[channel.id] ?? []).isEmpty || channel.id == connectedRoom)
        }.map(\.name))
    }
}
