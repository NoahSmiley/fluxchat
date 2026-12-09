import FluxChat
import FluxProtocol
import SwiftUI

/// Someone's profile as the desktop's card draws it (src/components/profile/ProfileCard.tsx):
/// their header across the top at 3:1 (a graphite band when they have none), an 80-point face over
/// its lower edge cut out of the card's surface, the name the server shows (a nickname, the
/// username under it) with their role, their status, the room they're in, and since when they've
/// been a member, on hairlines. Your own card on You is the one everyone else sees.
struct ProfileCard: View {
    let userId: String
    /// The card's surface, which the face is cut out of.
    var surface: Color = Theme.bgTertiary
    /// A picture just picked, shown before the server has it (Edit profile).
    var pendingAvatar: UIImage?
    var pendingBanner: UIImage?
    @Environment(ChatStore.self) private var chat
    @Environment(\.dynamicTypeSize) private var dynamicType

    static let face: CGFloat = 80
    static let cut: CGFloat = 6

    var body: some View {
        let person = Person(userId: userId, chat: chat)
        VStack(alignment: .leading, spacing: 0) {
            banner(person)
            Avatar(name: person.name, url: pendingAvatar == nil ? person.image : nil, size: Self.face,
                   status: person.dot, surface: surface)
                .overlay {
                    if let pendingAvatar {
                        Image(uiImage: pendingAvatar).resizable().scaledToFill().clipShape(Circle())
                    }
                }
                .padding(Self.cut)
                .background(Circle().fill(surface))
                .padding(.leading, 16 - Self.cut)
                .padding(.top, -(Self.face / 2 + Self.cut))
            identity(person)
            if let room = person.room {
                Theme.border.frame(height: 1)
                HStack(spacing: 8) {
                    IconView(icon: .inRoom, size: 16).foregroundStyle(Theme.accent)
                    Text("In \(Text(room).foregroundStyle(Theme.textPrimary).fontWeight(.medium))")
                        .type(.sm)
                        .foregroundStyle(Theme.textSecondary)
                        .lineLimit(1)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .accessibilityElement(children: .combine)
            }
            if let joined = person.joined {
                Theme.border.frame(height: 1)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Member since")
                        .type(.label)
                        .foregroundStyle(Theme.textMuted)
                    Text(joined)
                        .type(.sm)
                        .monospacedDigit()
                        .foregroundStyle(Theme.textPrimary)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .accessibilityElement(children: .combine)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(surface))
        .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("profile-card")
    }

    @ViewBuilder
    private func banner(_ person: Person) -> some View {
        if let pendingBanner {
            Color.clear
                .aspectRatio(3, contentMode: .fit)
                .overlay { Image(uiImage: pendingBanner).resizable().scaledToFill() }
                .clipped()
        } else if let url = person.banner.flatMap(URL.init(string:)) {
            Theme.bgHover
                .aspectRatio(3, contentMode: .fit)
                .overlay { RemoteImage(url: url, maxPixel: 1200) { Theme.bgHover } }
                .clipped()
                .accessibilityHidden(true)
        } else {
            // No header: a short band, not a large blank slab.
            Theme.bgHover.frame(height: 64).accessibilityHidden(true)
        }
    }

    private func identity(_ person: Person) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(person.name)
                    .type(size: 18, leading: 24, .semibold)
                    .foregroundStyle(Theme.textPrimary)
                    .lineLimit(dynamicType.isAccessibilitySize ? 3 : 2)
                    .accessibilityIdentifier("profile-name")
                if let role = person.role { Badge(label: role) }
            }
            if let username = person.username {
                Text(username)
                    .type(.sm)
                    .foregroundStyle(Theme.textSecondary)
                    .lineLimit(1)
                    .accessibilityLabel("Username \(username)")
            }
            HStack(spacing: 6) {
                if let color = Avatar.statusColor(person.dot) {
                    Circle().fill(color).frame(width: 8, height: 8)
                } else if person.status == "invisible" {
                    Circle().strokeBorder(Theme.textMuted, lineWidth: 1.5).frame(width: 8, height: 8)
                } else {
                    Circle().fill(Theme.textMuted).frame(width: 8, height: 8)
                }
                Text(Avatar.statusLabel(person.status))
                    .type(size: 12, leading: 16)
                    .foregroundStyle(Theme.textSecondary)
            }
            .padding(.top, 8)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("profile-status")
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 16)
    }
}

/// Whom a card is about, as this phone knows them.
struct Person {
    let name: String
    /// Their username, under a nickname.
    let username: String?
    let image: String?
    let banner: String?
    /// "Owner" or "Admin".
    let role: String?
    /// online, idle, dnd, invisible (to yourself) or offline.
    let status: String
    /// The status a dot shows.
    let dot: String?
    let room: String?
    let joined: String?
    let member: Member?
    let isMe: Bool

    @MainActor
    init(userId: String, chat: ChatStore) {
        let member = chat.members[userId]
        let isMe = userId == chat.me.id
        self.member = member
        self.isMe = isMe
        name = member?.displayName ?? chat.name(of: userId)
        username = member?.nickname == nil ? nil : member?.username
        image = member?.image ?? (isMe ? chat.me.image : nil)
        banner = member?.bannerCss ?? (isMe ? chat.me.bannerCss : nil)
        role = member.flatMap { $0.role == "member" ? nil : MemberRules.roleLabel($0.role) }
        // Only you see that you're invisible; everyone else sees you offline.
        let raw = isMe ? chat.myStatus : (chat.presence[userId] ?? "offline")
        status = ["online", "idle", "dnd"].contains(raw) || (isMe && raw == "invisible") ? raw : "offline"
        dot = ["online", "idle", "dnd"].contains(status) ? status : nil
        room = chat.roomNames[userId]
        joined = FormDates.day(member?.joinedAt)
    }
}
