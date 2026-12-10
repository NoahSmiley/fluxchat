import FluxChat
import FluxProtocol
import SwiftUI

/// A member as Home's faces, the people sheet and the card show them.
struct MemberEntry: Identifiable, Equatable {
    let member: Member
    /// online, idle, dnd or offline (yours as you set it).
    let status: String
    let online: Bool
    let room: String?
    let isMe: Bool

    var id: String { member.userId }

    /// "In Lounge", or the status in words.
    var detail: String {
        if let room { return "In \(room)" }
        return Avatar.statusLabel(online ? status : "offline")
    }

    @MainActor
    static func of(_ userId: String, in chat: ChatStore) -> MemberEntry? {
        guard let member = chat.members[userId] else { return nil }
        let isMe = userId == chat.me.id
        let status = isMe ? chat.myStatus : (chat.presence[userId] ?? "offline")
        let online = isMe || ["online", "idle", "dnd"].contains(status)
        return MemberEntry(member: member, status: status, online: online, room: chat.roomNames[userId], isMe: isMe)
    }

    /// You first, then who is online, then who isn't, each by name, as the desktop's rail lists
    /// them (ServerSidebar.tsx).
    @MainActor
    static func all(_ chat: ChatStore) -> [MemberEntry] {
        chat.members.keys.compactMap { of($0, in: chat) }.sorted { a, b in
            if a.isMe != b.isMe { return a.isMe }
            if a.online != b.online { return a.online }
            return a.member.username.localizedCaseInsensitiveCompare(b.member.username) == .orderedAscending
        }
    }
}
