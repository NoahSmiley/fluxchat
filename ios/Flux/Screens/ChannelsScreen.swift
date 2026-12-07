import FluxChat
import FluxProtocol
import SwiftUI

/// The community's text channels, in the desktop sidebar's order: channels before categories
/// within each parent, each by position. A tap opens the channel.
struct ChannelsScreen: View {
    @Environment(AuthModel.self) private var auth
    @Environment(Session.self) private var session
    @Environment(ChatStore.self) private var chat
    @State private var path: [Route] = []

    enum Route: Hashable {
        case channel(String)
        case members
        case search
    }

    /// The statuses you can set, as the desktop names them.
    private static let statuses: [(value: String, label: String)] = [
        ("online", "Online"), ("idle", "Idle"), ("dnd", "Do not disturb"), ("invisible", "Invisible"),
    ]

    var body: some View {
        NavigationStack(path: $path) {
            content
                .background(Theme.bgPrimary)
                .navigationTitle(chat.community?.name ?? "")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        NavigationLink(value: Route.search) {
                            IconView(icon: .search, size: 20).foregroundStyle(Theme.textSecondary)
                        }
                        .accessibilityLabel("Search")
                        .accessibilityIdentifier("search")
                        NavigationLink(value: Route.members) {
                            IconView(icon: .members, size: 20).foregroundStyle(Theme.textSecondary)
                        }
                        .accessibilityLabel("Members")
                        account
                    }
                }
                .navigationDestination(for: Route.self) { route in
                    switch route {
                    case .channel(let id): ChatScreen(channelId: id)
                    case .members: MembersScreen()
                    case .search: SearchScreen { path.append(.channel($0)) }
                    }
                }
                // A tapped notification opens its channel, over whatever was open.
                .onChange(of: PushCenter.shared.requested, initial: true) { _, requested in
                    guard let requested else { return }
                    PushCenter.shared.requested = nil
                    path = [.channel(requested)]
                }
                #if DEBUG
                // For looking at screens: `-FluxOpen general` opens that channel once it's listed.
                .onChange(of: chat.channels.count) {
                    guard path.isEmpty, let name = UserDefaults.standard.string(forKey: "FluxOpen") else { return }
                    if name == "members" {
                        path = [.members]
                    } else if name == "search" {
                        path = [.search]
                    } else if let channel = chat.channels.first(where: { $0.name == name }) {
                        path = [.channel(channel.id)]
                    }
                }
                #endif
        }
    }

    @ViewBuilder
    private var content: some View {
        switch chat.state {
        case .loading:
            DelayedSpinner()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        case .failed(let message):
            VStack(spacing: 12) {
                Text(message)
                    .type(.md)
                    .foregroundStyle(Theme.textSecondary)
                Button("Retry") { Task { await chat.load() } }
                    .buttonStyle(FluxButtonStyle(variant: .secondary, height: 28, fullWidth: false))
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        case .loaded:
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(chat.channelRows) { row in
                        if row.channel.type == .category {
                            CategoryRow(row: row)
                        } else {
                            let state = chat.readState(row.channel.id)
                            let muted = chat.isMuted(row.channel)
                            Button { path.append(.channel(row.channel.id)) } label: {
                                ChannelRowLabel(row: row, unread: state.unread && !muted, mentions: state.mentions, muted: muted)
                            }
                            .buttonStyle(RowButtonStyle())
                            .contextMenu { channelMenu(row.channel) }
                            .accessibilityIdentifier("channel-\(row.channel.name)")
                        }
                    }
                }
                .padding(.vertical, 8)
            }
        }
    }

    /// "Flux 0.1 (12)", from the bundle.
    private static var version: String {
        let info = Bundle.main.infoDictionary
        let short = info?["CFBundleShortVersionString"] as? String ?? "?"
        let build = info?["CFBundleVersion"] as? String ?? "?"
        return "Flux \(short) (\(build))"
    }

    /// What a channel notifies about, as the desktop names the choices.
    private static let levels: [(value: String, label: String)] = [
        ("all", "All messages"), ("only_mentions", "Only @mentions"), ("none", "Nothing"),
    ]

    /// A channel's long press: read it, mute it, or choose what it notifies about. Saved on the
    /// server, so every device follows.
    @ViewBuilder
    private func channelMenu(_ channel: Channel) -> some View {
        if chat.readState(channel.id).unread || chat.readState(channel.id).mentions > 0 {
            Button("Mark as read") { chat.markRead(channel.id) }
        }
        let settings = chat.notificationSettings
        Button(chat.isMuted(channel) ? "Unmute channel" : "Mute channel") {
            var next = settings
            if chat.isMuted(channel) { next.mutedChannels[channel.id] = nil } else { next.mutedChannels[channel.id] = -1 }
            Task { await chat.setNotificationSettings(next) }
        }
        Picker("Notifications", selection: Binding(
            get: { settings.channelSettings[channel.id] ?? "default" },
            set: { value in
                var next = settings
                next.channelSettings[channel.id] = value == "default" ? nil : value
                Task { await chat.setNotificationSettings(next) }
            }
        )) {
            Text("Use default").tag("default")
            ForEach(Self.levels, id: \.value) { Text($0.label).tag($0.value) }
        }
        .pickerStyle(.menu)
    }

    private var account: some View {
        Menu {
            Section(chat.name(of: session.me.id)) {
                Picker("Status", selection: Binding(get: { chat.myStatus }, set: { chat.setStatus($0) })) {
                    ForEach(Self.statuses, id: \.value) { status in
                        Text(status.label).tag(status.value)
                    }
                }
                Picker("Notifications", selection: Binding(
                    get: { chat.notificationSettings.defaultChannelSetting },
                    set: { value in
                        var next = chat.notificationSettings
                        next.defaultChannelSetting = value
                        Task { await chat.setNotificationSettings(next) }
                    }
                )) {
                    ForEach(Self.levels, id: \.value) { Text($0.label).tag($0.value) }
                }
                .pickerStyle(.menu)
            }
            Button {
                Task { await auth.signOut() }
            } label: {
                Label { Text("Sign out") } icon: { Image(Icon.signOut.rawValue).renderingMode(.template) }
            }
            Section {
                Text(Self.version)
            }
        } label: {
            Avatar(name: chat.name(of: session.me.id), url: chat.image(of: session.me.id), size: 28,
                   status: chat.myStatus == "invisible" ? nil : chat.myStatus)
        }
        .accessibilityLabel("Account")
    }
}

/// A channel: brighter with a dot at the edge while it has something new, a count of the
/// mentions waiting, quieter when muted.
private struct ChannelRowLabel: View {
    let row: ChannelRow
    var unread = false
    var mentions = 0
    var muted = false

    var body: some View {
        HStack(spacing: 8) {
            Text(row.channel.name)
                .type(.lg, unread ? .semibold : .regular)
                .foregroundStyle(unread ? Theme.textPrimary : muted ? Theme.textMuted.opacity(0.7) : Theme.textSecondary)
                .lineLimit(1)
            Spacer(minLength: 0)
            if mentions > 0 {
                Text(mentions > 99 ? "99+" : "\(mentions)")
                    .type(.xs, .semibold)
                    .monospacedDigit()
                    .foregroundStyle(Color.white)
                    .padding(.horizontal, 6)
                    .frame(minWidth: 20, minHeight: 20)
                    .background(Capsule().fill(Theme.danger))
            }
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .padding(.leading, 16 + CGFloat(row.depth) * 16)
        .padding(.trailing, 16)
        .overlay(alignment: .leading) {
            if unread {
                UnevenRoundedRectangle(bottomTrailingRadius: 4, topTrailingRadius: 4)
                    .fill(Theme.textPrimary)
                    .frame(width: 4, height: 8)
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(row.channel.name)
        .accessibilityValue([unread ? "unread" : nil, mentions > 0 ? "\(mentions) \(mentions == 1 ? "mention" : "mentions")" : nil,
                             muted ? "muted" : nil].compactMap { $0 }.joined(separator: ", "))
    }
}

/// A category: a quiet heading for the channels under it.
private struct CategoryRow: View {
    let row: ChannelRow

    var body: some View {
        HStack(spacing: 8) {
            IconView(icon: .folder)
            Text(row.channel.name)
                .type(.sm, .medium)
                .lineLimit(1)
        }
        .foregroundStyle(Theme.textMuted)
        .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
        .padding(.leading, 16 + CGFloat(row.depth) * 16)
        .padding(.top, 8)
        .accessibilityAddTraits(.isHeader)
    }
}

/// A row that tints while pressed, as rows on the desktop do while pointed at.
struct RowButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? Theme.pressed : .clear)
    }
}
