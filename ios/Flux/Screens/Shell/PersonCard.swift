import FluxChat
import FluxProtocol
import SwiftUI

/// A member as Home's faces, the people sheet and the card show them.
struct MemberEntry: Identifiable {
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

/// A person's card, opened from their face on Home or in the people sheet: their face, name, role,
/// presence, when they joined and the room they're in, as the desktop's profile card says it.
struct PersonCard: View {
    let userId: String
    @Environment(ChatStore.self) private var chat

    var body: some View {
        let person = MemberEntry.of(userId, in: chat)
        VStack(alignment: .leading, spacing: 0) {
            if let person {
                Avatar(name: person.member.username, url: person.member.image, size: 72,
                       status: person.online && person.status != "invisible" ? person.status : nil, surface: Theme.bgTertiary)
                    .opacity(person.online ? 1 : 0.6)
                    .padding(.bottom, 12)
                HStack(spacing: 8) {
                    Text(person.member.username)
                        .type(.xl2, .semibold)
                        .foregroundStyle(Theme.textPrimary)
                        .lineLimit(1)
                    if person.member.role != "member" {
                        Badge(label: person.member.role == "owner" ? "Owner" : "Admin")
                    }
                }
                // As the desktop's profile card: the status; the room they're in; when they joined.
                HStack(spacing: 6) {
                    if let color = Avatar.statusColor(person.online ? person.status : nil) {
                        Circle().fill(color).frame(width: 8, height: 8)
                    }
                    Text(Avatar.statusLabel(person.online ? person.status : "offline"))
                        .type(.sm)
                        .foregroundStyle(Theme.textSecondary)
                }
                .padding(.top, 4)
                if let room = person.room {
                    Theme.border.frame(height: 1).padding(.vertical, 14)
                    HStack(spacing: 8) {
                        IconView(icon: .inRoom, size: 16).foregroundStyle(Theme.accent)
                        Text("In \(Text(room).foregroundStyle(Theme.textPrimary).fontWeight(.semibold))")
                            .type(.md)
                            .foregroundStyle(Theme.textSecondary)
                    }
                }
                if let joined = person.member.joinedAt.flatMap(Timestamp.parse) {
                    Theme.border.frame(height: 1).padding(.vertical, 14)
                    Text("Member since")
                        .type(.label)
                        .foregroundStyle(Theme.textMuted)
                    Text(joined.formatted(date: .abbreviated, time: .omitted))
                        .type(.md)
                        .foregroundStyle(Theme.textPrimary)
                        .padding(.top, 2)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(20)
        .presentationDetents([.height(person == nil ? 120 : person?.room == nil ? 230 : 280)])
        .presentationBackground(Theme.bgTertiary)
        .presentationCornerRadius(Theme.radiusLarge)
        .presentationDragIndicator(.visible)
    }

    private var person: MemberEntry? { MemberEntry.of(userId, in: chat) }
}
