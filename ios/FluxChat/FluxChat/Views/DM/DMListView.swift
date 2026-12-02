import SwiftUI

/// The user's DM conversations with a name filter. Not shown anywhere yet: the drawer has no DM
/// entry point. Hand `onSelect` the drawer's `onSelectDM` to wire it up.
struct DMListView: View {
    @Environment(ChatState.self) private var chatState

    let onSelect: (DMChannel) -> Void

    @State private var filter = ""

    private var filteredChannels: [DMChannel] {
        guard !filter.isEmpty else { return chatState.dmChannels }
        return chatState.dmChannels.filter { $0.otherUser.username.localizedCaseInsensitiveContains(filter) }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("DIRECT MESSAGES")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Theme.textMuted)
                    .tracking(0.5)
                Spacer()
            }
            .padding(.horizontal, 16)
            .padding(.top, 16)
            .padding(.bottom, 10)

            filterField

            if chatState.dmChannels.isEmpty {
                placeholder(icon: "bubble.left.and.bubble.right", title: "No conversations yet",
                            detail: "Start a DM from a user's profile")
            } else if filteredChannels.isEmpty {
                placeholder(icon: nil, title: "No results found", detail: nil)
            } else {
                ScrollView {
                    LazyVStack(spacing: 2) {
                        ForEach(filteredChannels) { channel in
                            row(channel)
                                .onTapGesture { onSelect(channel) }
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.top, 4)
                }
                .refreshable { await chatState.loadDMChannels() }
            }
        }
        .background(Theme.bgPrimary)
        .task { await chatState.loadDMChannels() }
    }

    private var filterField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(Theme.textMuted)
                .font(.system(size: 13))
            TextField("Search conversations...", text: $filter)
                .foregroundStyle(Theme.textPrimary)
                .font(.system(size: 14))
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(Theme.bgInput)
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.bgTertiary, lineWidth: 1))
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
    }

    private func row(_ channel: DMChannel) -> some View {
        let isSelected = chatState.selectedDMChannelId == channel.id
        let isOnline = chatState.onlineUsers.contains(channel.otherUser.id)
        let onlineGreen = Color(red: 0.298, green: 0.686, blue: 0.314)

        return HStack(spacing: 12) {
            ZStack(alignment: .bottomTrailing) {
                AvatarView(username: channel.otherUser.username, image: channel.otherUser.image, size: 36)
                if isOnline {
                    Circle()
                        .fill(onlineGreen)
                        .frame(width: 10, height: 10)
                        .overlay(Circle().stroke(Theme.bgPrimary, lineWidth: 2))
                        .offset(x: 1, y: 1)
                }
            }

            Text(channel.otherUser.username)
                .font(.system(size: 14, weight: isSelected ? .semibold : .medium))
                .foregroundStyle(isSelected ? .white : Theme.textSecondary)
                .lineLimit(1)

            Spacer()

            if isOnline {
                Circle()
                    .fill(onlineGreen)
                    .frame(width: 6, height: 6)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(isSelected ? Color.white.opacity(0.08) : .clear)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .contentShape(Rectangle())
    }

    private func placeholder(icon: String?, title: String, detail: String?) -> some View {
        VStack(spacing: 12) {
            Spacer()
            if let icon {
                Image(systemName: icon)
                    .font(.system(size: 36))
                    .foregroundStyle(Theme.textMuted.opacity(0.6))
            }
            Text(title)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(Theme.textMuted)
            if let detail {
                Text(detail)
                    .font(.system(size: 13))
                    .foregroundStyle(Theme.textMuted.opacity(0.7))
            }
            Spacer()
        }
        .frame(maxWidth: .infinity)
    }
}
