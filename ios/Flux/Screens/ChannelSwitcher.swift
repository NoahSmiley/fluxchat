import FluxChat
import FluxProtocol
import SwiftUI

/// The channel menu, from the chat header's name: a field to find a channel by name, the rooms
/// with who is in them, then the channels under their categories, the open one checked and the
/// ones with something new marked. A channel switches the chat to it in place.
struct ChannelSwitcher: View {
    let current: String
    let close: () -> Void
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav
    @State private var query = ""

    var body: some View {
        VStack(spacing: 0) {
            find
            ViewThatFits(in: .vertical) {
                list
                ScrollView { list }
                    .scrollDismissesKeyboard(.immediately)
            }
        }
        .padding(.vertical, 10)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLarge).fill(Theme.bgTertiary))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLarge).strokeBorder(Theme.border))
        .shadow(color: .black.opacity(0.5), radius: 20, y: 16)
        .padding(.horizontal, 8)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("channel-switcher")
    }

    private var find: some View {
        HStack(spacing: 8) {
            IconView(icon: .search, size: 17).foregroundStyle(Theme.textMuted)
            TextField("", text: $query, prompt: Text("Find a channel").foregroundStyle(Theme.textMuted))
                .type(size: 14, leading: 18)
                .foregroundStyle(Theme.textPrimary)
                .tint(Theme.accent)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .accessibilityIdentifier("find-channel")
        }
        .padding(.horizontal, 12)
        .frame(height: 40)
        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.bgInput))
        .padding(.horizontal, 10)
    }

    private var list: some View {
        let rooms = chat.rooms.filter(matches)
        return VStack(alignment: .leading, spacing: 0) {
            if !rooms.isEmpty {
                label("Rooms").padding(.top, 4)
                ForEach(rooms) { room in roomRow(room) }
            }
            ForEach(groups, id: \.title) { group in
                label(group.title)
                ForEach(group.channels) { channel in channelRow(channel) }
            }
            if rooms.isEmpty, groups.isEmpty {
                Text("No channel is called that.")
                    .type(size: 14, leading: 18)
                    .foregroundStyle(Theme.textMuted)
                    .padding(.horizontal, 16)
                    .padding(.top, 14)
            }
        }
    }

    /// The channels outside any category, then each category's, in the sidebar's order.
    private var groups: [(title: String, channels: [Channel])] {
        let rows = chat.channelRows
        var groups: [(title: String, channels: [Channel])] = [
            ("Channels", rows.map(\.channel).filter { $0.type == .text && $0.parentId == nil && matches($0) }),
        ]
        for row in rows where row.channel.type == .category {
            groups.append((row.channel.name, rows.map(\.channel).filter { $0.type == .text && $0.parentId == row.channel.id && matches($0) }))
        }
        return groups.filter { !$0.channels.isEmpty }
    }

    private func matches(_ channel: Channel) -> Bool {
        let wanted = query.trimmingCharacters(in: .whitespaces)
        return wanted.isEmpty || channel.name.localizedCaseInsensitiveContains(wanted)
    }

    private func label(_ title: String) -> some View {
        Text(title)
            .type(size: 11.5, leading: 14, .semibold, tracking: 0.06, uppercase: true)
            .foregroundStyle(Theme.textMuted)
            .padding(.horizontal, 16)
            .padding(.bottom, 6)
            .frame(maxWidth: .infinity, minHeight: 28, alignment: .bottomLeading)
            .accessibilityAddTraits(.isHeader)
    }

    private func roomRow(_ room: Channel) -> some View {
        let people = chat.voiceStates[room.id] ?? []
        return HStack(spacing: 10) {
            Button {
                close()
                nav.room = room.id
            } label: {
                HStack(spacing: 10) {
                    RoomGlyph(size: 16)
                    Text(room.name)
                        .type(size: 14, leading: 18, .medium)
                        .foregroundStyle(people.isEmpty ? Theme.textSecondary : Theme.textPrimary)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    FacePile(people: people, size: 22, surface: Theme.bgTertiary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(people.isEmpty ? "\(room.name), empty" : "\(room.name): \(people.map { chat.displayName(of: $0.userId) }.joined(separator: ", "))")
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("menu-room-\(room.name)")
            JoinButton(room: room.id)
        }
        .padding(.horizontal, 10)
        .frame(height: 44)
        .padding(.horizontal, 6)
    }

    private func channelRow(_ channel: Channel) -> some View {
        let state = chat.readState(channel.id)
        let muted = chat.isMuted(channel)
        let on = channel.id == current
        let unread = !muted && !on && (state.unread || state.mentions > 0)
        return Button {
            close()
            nav.switchTo(channel.id)
        } label: {
            HStack(spacing: 10) {
                Text(channel.name)
                    .type(size: 14, leading: 18, unread ? .semibold : on ? .medium : .regular)
                    .foregroundStyle(on || unread ? Theme.textPrimary : muted ? Theme.textMuted : Theme.textSecondary)
                    .lineLimit(1)
                Spacer(minLength: 8)
                if on {
                    IconView(icon: .check, size: 16).foregroundStyle(Theme.accent)
                } else if !muted, state.mentions > 0 {
                    Badge(count: state.mentions, tone: .mention)
                } else if unread {
                    Circle().fill(Theme.textPrimary).frame(width: 8, height: 8)
                }
            }
            .padding(.horizontal, 10)
            .frame(height: 40)
            .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(on ? Theme.modifierActive : .clear))
            .contentShape(Rectangle())
            .padding(.horizontal, 6)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(channel.name)
        .accessibilityValue([on ? "open" : nil, state.mentions > 0 && !muted ? "\(state.mentions) mentions" : nil,
                             unread && state.mentions == 0 ? "unread" : nil].compactMap { $0 }.joined(separator: ", "))
        .accessibilityAddTraits(on ? [.isSelected] : [])
        .accessibilityIdentifier("menu-channel-\(channel.name)")
    }
}
