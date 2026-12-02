import SwiftUI

/// The left drawer, laid out like the desktop ServerSidebar: a narrow strip of member avatars
/// with the settings button, beside the selected server's channels grouped by category.
struct ChannelDrawerView: View {
    let onSelectChannel: (Channel) -> Void
    /// Presents a DM conversation. Nothing in the drawer offers DMs yet; MainView already handles it.
    let onSelectDM: (DMChannel) -> Void
    let onOpenSettings: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            MemberStrip(onOpenSettings: onOpenSettings)

            Rectangle()
                .fill(Theme.border)
                .frame(width: 1)

            ChannelList(onSelectChannel: onSelectChannel)
        }
        .background(Theme.bgPrimary)
    }
}

/// The logo (back to the first server), the selected server's members (you, then online,
/// then offline and dimmed; tap one for their name), and the settings button.
private struct MemberStrip: View {
    @Environment(AuthState.self) private var authState
    @Environment(ChatState.self) private var chatState

    let onOpenSettings: () -> Void

    @State private var labeledMemberId: String?

    var body: some View {
        VStack(spacing: 0) {
            Button {
                if let first = chatState.servers.first {
                    chatState.selectServer(first.id)
                }
            } label: {
                FluxLogoView(size: 36)
                    .foregroundStyle(.white)
                    .frame(width: 60, height: 48)
            }
            .buttonStyle(.plain)

            RoundedRectangle(cornerRadius: 1)
                .fill(Color.white.opacity(0.08))
                .frame(width: 32, height: 2)
                .padding(.bottom, 8)

            ScrollView(.vertical, showsIndicators: false) {
                LazyVStack(spacing: 6) {
                    ForEach(members) { member in
                        avatar(member)
                    }
                }
                .padding(.vertical, 4)
            }

            Spacer(minLength: 0)

            VStack(spacing: 6) {
                // FluxFloat has no iOS screen yet; the button is a placeholder.
                stripButton(icon: "bag.fill") {}
                stripButton(icon: "gearshape.fill", action: onOpenSettings)
            }
            .padding(.bottom, 10)
        }
        .frame(width: 60)
        .background(Theme.bgSecondary)
    }

    private var members: [Member] {
        guard let serverId = chatState.selectedServerId else { return [] }
        return (chatState.membersByServer[serverId] ?? []).sorted { lhs, rhs in
            let (lhsRank, rhsRank) = (rank(lhs), rank(rhs))
            if lhsRank != rhsRank { return lhsRank < rhsRank }
            return lhs.username.localizedCaseInsensitiveCompare(rhs.username) == .orderedAscending
        }
    }

    private func rank(_ member: Member) -> Int {
        if member.userId == authState.user?.id { return 0 }
        return chatState.onlineUsers.contains(member.userId) ? 1 : 2
    }

    private func avatar(_ member: Member) -> some View {
        ZStack {
            AvatarView(username: member.username, image: member.image, size: 38)
                .opacity(rank(member) < 2 ? 1 : 0.4)

            if labeledMemberId == member.userId {
                Text(member.username)
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(Theme.textPrimary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .background(Theme.bgTertiary)
                    .clipShape(RoundedRectangle(cornerRadius: 4))
                    .offset(x: 44)
                    .transition(.opacity.combined(with: .scale(scale: 0.8)))
            }
        }
        .frame(width: 48, height: 42)
        .contentShape(Rectangle())
        .onTapGesture {
            withAnimation(.easeInOut(duration: 0.15)) {
                labeledMemberId = labeledMemberId == member.userId ? nil : member.userId
            }
        }
    }

    private func stripButton(icon: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 16))
                .foregroundStyle(Theme.textMuted)
                .frame(width: 40, height: 40)
                .background(Theme.bgTertiary)
                .clipShape(Circle())
        }
        .buttonStyle(.plain)
    }
}

/// The selected server's channels: uncategorized ones first, then each category, collapsible.
private struct ChannelList: View {
    @Environment(ChatState.self) private var chatState

    let onSelectChannel: (Channel) -> Void

    @State private var collapsedCategories: Set<String> = []

    private struct ChannelSection: Identifiable {
        let id: String
        let category: Channel?
        let channels: [Channel]
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let serverId = chatState.selectedServerId {
                ScrollView(.vertical, showsIndicators: false) {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(sections(chatState.channelsByServer[serverId] ?? [])) { section in
                            if let category = section.category {
                                categorySection(category, channels: section.channels)
                            } else {
                                ForEach(section.channels) { channelRow($0) }
                            }
                        }
                    }
                    .padding(.top, 8)
                    .padding(.bottom, 16)
                }
                .refreshable {
                    async let channels: Void = chatState.loadChannels(serverId: serverId)
                    async let members: Void = chatState.loadMembers(serverId: serverId)
                    _ = await (channels, members)
                }
            } else {
                Spacer()
                ProgressView()
                    .tint(Theme.textMuted)
                    .frame(maxWidth: .infinity)
                Spacer()
            }
        }
        .background(Theme.bgPrimary)
    }

    private func sections(_ channels: [Channel]) -> [ChannelSection] {
        let sorted = channels.sorted { $0.position < $1.position }
        let uncategorized = sorted.filter { $0.parentId == nil && $0.type != .category }
        let categories = sorted.filter { $0.parentId == nil && $0.type == .category }

        var sections: [ChannelSection] = []
        if !uncategorized.isEmpty {
            sections.append(ChannelSection(id: "root", category: nil, channels: uncategorized))
        }
        for category in categories {
            let children = sorted.filter { $0.parentId == category.id && $0.type != .category }
            sections.append(ChannelSection(id: category.id, category: category, channels: children))
        }
        return sections
    }

    private func categorySection(_ category: Channel, channels: [Channel]) -> some View {
        let isCollapsed = collapsedCategories.contains(category.id)
        return VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.easeInOut(duration: 0.15)) {
                    if isCollapsed {
                        collapsedCategories.remove(category.id)
                    } else {
                        collapsedCategories.insert(category.id)
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .bold))
                        .foregroundStyle(Theme.textMuted)
                        .rotationEffect(.degrees(isCollapsed ? 0 : 90))
                    Text(category.name.uppercased())
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Theme.textMuted)
                        .tracking(0.5)
                        .lineLimit(1)
                    Spacer()
                }
                .padding(.horizontal, 12)
                .padding(.top, 18)
                .padding(.bottom, 4)
            }
            .buttonStyle(.plain)

            if !isCollapsed {
                ForEach(channels) { channelRow($0) }
            }
        }
    }

    private func channelRow(_ channel: Channel) -> some View {
        let isSelected = channel.id == chatState.selectedChannelId
        let isUnread = chatState.unreadChannels.contains(channel.id)
        let participants = chatState.channelParticipants[channel.id] ?? []

        return Button {
            onSelectChannel(channel)
        } label: {
            HStack(spacing: 8) {
                Image(systemName: icon(for: channel.type))
                    .font(.system(size: 15))
                    .foregroundStyle(isSelected || isUnread ? Theme.textPrimary : Theme.textMuted)
                    .frame(width: 20)

                Text(channel.name)
                    .font(.system(size: 15))
                    .foregroundStyle(isSelected || isUnread ? Theme.textPrimary : Theme.textSecondary)
                    .fontWeight(isUnread ? .semibold : .regular)
                    .lineLimit(1)

                Spacer()

                if channel.type == .voice && !participants.isEmpty {
                    Text("\(participants.count)")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Theme.textPrimary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.green.opacity(0.2))
                        .clipShape(Capsule())
                }

                if isUnread && !isSelected {
                    Circle()
                        .fill(.white)
                        .frame(width: 6, height: 6)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(isSelected ? Color.white.opacity(0.08) : .clear)
            .clipShape(RoundedRectangle(cornerRadius: 6))
            .padding(.horizontal, 6)
        }
        .buttonStyle(.plain)
    }

    private func icon(for type: ChannelType) -> String {
        switch type {
        case .text: "text.bubble"
        case .voice: "speaker.wave.2.fill"
        case .game: "gamecontroller.fill"
        case .category: "folder.fill"
        }
    }
}
