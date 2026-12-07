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
                            Button { path.append(.channel(row.channel.id)) } label: { ChannelRowLabel(row: row) }
                                .buttonStyle(RowButtonStyle())
                                .accessibilityIdentifier("channel-\(row.channel.name)")
                        }
                    }
                }
                .padding(.vertical, 8)
            }
        }
    }

    private var account: some View {
        Menu {
            Section(chat.name(of: session.me.id)) {
                Picker("Status", selection: Binding(get: { chat.myStatus }, set: { chat.setStatus($0) })) {
                    ForEach(Self.statuses, id: \.value) { status in
                        Text(status.label).tag(status.value)
                    }
                }
            }
            Button {
                Task { await auth.signOut() }
            } label: {
                Label { Text("Sign out") } icon: { Image(Icon.signOut.rawValue).renderingMode(.template) }
            }
        } label: {
            Avatar(name: chat.name(of: session.me.id), url: chat.image(of: session.me.id), size: 28,
                   status: chat.myStatus == "invisible" ? nil : chat.myStatus)
        }
        .accessibilityLabel("Account")
    }
}

private struct ChannelRowLabel: View {
    let row: ChannelRow

    var body: some View {
        Text(row.channel.name)
            .type(.lg)
            .foregroundStyle(Theme.textSecondary)
            .lineLimit(1)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .padding(.leading, 16 + CGFloat(row.depth) * 16)
            .padding(.trailing, 16)
            .contentShape(Rectangle())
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
