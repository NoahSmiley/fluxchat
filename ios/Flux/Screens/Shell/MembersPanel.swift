import FluxChat
import FluxProtocol
import SwiftUI

/// The column a swipe left shows: everyone in the community, online first, each with their
/// presence and where they are ("In Lounge"), as the desktop's rail and its cards say it.
struct MembersPanel: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav

    var body: some View {
        let people = MemberEntry.all(chat)
        let online = people.filter(\.online)
        let offline = people.filter { !$0.online }
        VStack(spacing: 0) {
            ColumnHeader(title: "Members", subtitle: placeName) {
                Button { nav.searching = true } label: { IconView(icon: .search, size: 20) }
                    .buttonStyle(IconButtonStyle())
                    .accessibilityLabel("Search")
            }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    section("Online", online)
                    section("Offline", offline)
                }
                .padding(.bottom, 16)
            }
        }
        .background(Theme.bgSecondary)
        .overlay(alignment: .leading) { Theme.border.frame(width: 1).ignoresSafeArea() }
    }

    private var placeName: String? {
        guard case .channel(let id)? = nav.place, let name = chat.placeName(id) else { return nil }
        return name
    }

    @ViewBuilder
    private func section(_ title: String, _ people: [MemberEntry]) -> some View {
        if !people.isEmpty {
            SectionLabel(title: "\(title) \u{2014} \(people.count)")
                .monospacedDigit()
                .padding(.top, 12)
            ForEach(people) { person in
                Button { nav.person = person.id } label: { MemberRow(person: person) }
                    .buttonStyle(RowButtonStyle(radius: Theme.radiusMedium))
                    .padding(.horizontal, 8)
            }
        }
    }
}

/// A member as the lists show them.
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

    /// You first, then everyone by name.
    @MainActor
    static func all(_ chat: ChatStore) -> [MemberEntry] {
        chat.members.keys.compactMap { of($0, in: chat) }.sorted { a, b in
            if a.isMe != b.isMe { return a.isMe }
            return a.member.username.localizedCaseInsensitiveCompare(b.member.username) == .orderedAscending
        }
    }
}

private struct MemberRow: View {
    let person: MemberEntry
    @Scaled(52) private var height

    var body: some View {
        HStack(spacing: 12) {
            Avatar(name: person.member.username, url: person.member.image, size: 36,
                   status: person.online && person.status != "invisible" ? person.status : nil, surface: Theme.bgSecondary)
                .opacity(person.online ? 1 : 0.4)
            VStack(alignment: .leading, spacing: 0) {
                Text(person.member.username)
                    .type(.md, .medium)
                    .foregroundStyle(person.online ? Theme.textPrimary : Theme.textSecondary)
                    .lineLimit(1)
                if person.online {
                    Text(person.detail)
                        .type(.xs)
                        .foregroundStyle(Theme.textMuted)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            if person.member.role != "member" {
                Badge(label: person.member.role == "owner" ? "Owner" : "Admin")
            }
        }
        .padding(.horizontal, 8)
        .frame(minHeight: height)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

/// A person's card, opened from the rail or the members: their face, name, role, presence and
/// where they are.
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
                // As the desktop's card (UserCard): the status, when they joined, and the room they're in.
                HStack(spacing: 12) {
                    HStack(spacing: 6) {
                        if let color = Avatar.statusColor(person.online ? person.status : nil) {
                            Circle().fill(color).frame(width: 8, height: 8)
                        }
                        Text(Avatar.statusLabel(person.online ? person.status : "offline"))
                    }
                    if let joined = person.member.joinedAt.flatMap(Timestamp.parse) {
                        Text("Joined \(joined.formatted(.dateTime.month(.abbreviated).year()))")
                            .foregroundStyle(Theme.textMuted)
                    }
                }
                .type(.sm)
                .foregroundStyle(Theme.textSecondary)
                .padding(.top, 4)
                if let room = person.room {
                    Theme.border.frame(height: 1).padding(.vertical, 16)
                    HStack(spacing: 8) {
                        IconView(icon: .inRoom, size: 16).foregroundStyle(Theme.accent)
                        Text("In \(Text(room).foregroundStyle(Theme.textPrimary).fontWeight(.semibold))")
                            .type(.md)
                            .foregroundStyle(Theme.textSecondary)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(20)
        .presentationDetents([.height(person == nil ? 120 : person?.room == nil ? 190 : 250)])
        .presentationBackground(Theme.bgTertiary)
        .presentationCornerRadius(Theme.radiusLarge)
        .presentationDragIndicator(.visible)
    }

    private var person: MemberEntry? { MemberEntry.of(userId, in: chat) }
}
