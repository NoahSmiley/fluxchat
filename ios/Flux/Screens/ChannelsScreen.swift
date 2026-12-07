import FluxChat
import FluxProtocol
import SwiftUI

/// The community's text channels, in the desktop sidebar's order: channels before categories
/// within each parent, each by position. A tap opens the channel.
struct ChannelsScreen: View {
    @Environment(AuthModel.self) private var auth
    @Environment(Session.self) private var session
    @Environment(ChatStore.self) private var chat
    @State private var path: [String] = []

    var body: some View {
        NavigationStack(path: $path) {
            content
                .background(Theme.bgPrimary)
                .navigationTitle(chat.community?.name ?? "")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) { account }
                }
                .navigationDestination(for: String.self) { channelId in
                    ChatScreen(channelId: channelId)
                }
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
                            Button { path.append(row.channel.id) } label: { ChannelRowLabel(row: row) }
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
            Text(chat.name(of: session.me.id))
            Button {
                Task { await auth.signOut() }
            } label: {
                Label { Text("Sign out") } icon: { Image(Icon.signOut.rawValue).renderingMode(.template) }
            }
        } label: {
            Avatar(name: chat.name(of: session.me.id), url: chat.image(of: session.me.id), size: 28)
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
