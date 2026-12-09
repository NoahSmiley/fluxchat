import FluxChat
import FluxProtocol
import SwiftUI

/// The bar under the app's pages: Home, Channels, Messages (direct messages), and You.
struct TabBar: View {
    let nav: Navigator
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session

    var body: some View {
        HStack(spacing: 0) {
            item(.home, "Home") {
                FluxMark(size: 21)
            }
            item(.channels, "Channels") {
                IconView(icon: .hash, size: 20)
            }
            item(.messages, "Messages") {
                IconView(icon: .directMessages, size: 20)
            }
            item(.you, "You") {
                Avatar(name: chat.name(of: session.me.id), url: chat.image(of: session.me.id), size: 22,
                       status: chat.myStatus == "invisible" ? nil : chat.myStatus, surface: Theme.bgSecondary)
            }
        }
        .frame(height: Metrics.tabBar)
        .background(Theme.bgPrimary.ignoresSafeArea(edges: .bottom))
        .overlay(alignment: .top) { Theme.border.frame(height: 1) }
    }

    private func item<Mark: View>(_ tab: Navigator.Tab, _ label: String, count: Int = 0, @ViewBuilder mark: () -> Mark) -> some View {
        let active = nav.tab == tab
        return Button { nav.select(tab) } label: {
            VStack(spacing: 3) {
                mark()
                    .frame(height: 22)
                    .overlay(alignment: .topTrailing) {
                        if count > 0 { Badge(count: count, tone: .mention).offset(x: 16, y: -6) }
                    }
                Text(label)
                    .font(Inter.font(10, .medium))
            }
            .foregroundStyle(active ? Theme.textPrimary : Theme.textMuted)
            .opacity(active ? 1 : 0.85)
            // As Discord's bar sets them: the mark 10 under the hairline, the name's baseline on
            // the home indicator's area.
            .padding(.top, 10)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(count > 0 ? "\(label), \(count) unread" : label)
        .accessibilityAddTraits(active ? [.isSelected] : [])
        .accessibilityIdentifier("tab-\(label.lowercased())")
    }
}

/// A page's title in the page-title step over a hairline, with the back chevron before it on a
/// pushed page.
struct PageHeader: View {
    let title: String
    var back: (() -> Void)?

    var body: some View {
        HStack(spacing: 0) {
            if let back { BackButton(action: back) }
            Text(title)
                .type(.xl2, .semibold)
                .foregroundStyle(Theme.textPrimary)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
        }
        .padding(.leading, back == nil ? 16 : 4)
        .frame(height: Metrics.headerHeight)
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
    }
}

/// The chevron back to the page under this one.
struct BackButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            IconView(icon: .chevronRight, size: 22)
                .scaleEffect(x: -1, y: 1)
                .foregroundStyle(Theme.textSecondary)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Back")
        .accessibilityIdentifier("back")
    }
}

// MARK: - Messages

/// Direct messages are end-to-end encrypted, and their keys aren't on the phone yet: the place is
/// here, said plainly, until they are.
struct MessagesScreen: View {
    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: "Messages")
            VStack(alignment: .leading, spacing: 6) {
                Text("Direct messages are on the desktop for now.")
                    .type(.md, .medium)
                    .foregroundStyle(Theme.textPrimary)
                Text("They're end-to-end encrypted, and the phone doesn't have your keys yet. Your conversations stay on the computers you use Flux on.")
                    .type(.sm)
                    .foregroundStyle(Theme.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            Spacer()
        }
        .background(Theme.bgPrimary)
    }
}

// MARK: - Mentions

/// The messages that mention you, newest first, as the desktop's search finds them
/// ("mentions:" you), opened from Home's @; a tap opens the message's channel over it.
struct MentionsScreen: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(Navigator.self) private var nav
    @State private var found: [Message]?
    @State private var failed = false

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: "Mentions") { nav.back() }
            Group {
                if let found, !found.isEmpty {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(found) { message in
                                Button { nav.push(message.channelId) } label: {
                                    // Each mentions you: the mention bar and tint, as in the channel.
                                    ResultRow(message: message, mentionsYou: true)
                                }
                                .buttonStyle(RowButtonStyle())
                                .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
                            }
                        }
                    }
                } else if found != nil {
                    note("Nobody has mentioned you yet.", "When someone writes @\(chat.name(of: chat.me.id)), it shows here.")
                } else if failed {
                    VStack(spacing: 12) {
                        note("Couldn't load your mentions.", nil)
                        Button("Retry") { Task { await load() } }
                            .buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
                    }
                } else {
                    DelayedSpinner()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(Theme.bgPrimary)
        .task { await load() }
    }

    private func note(_ title: String, _ detail: String?) -> some View {
        VStack(spacing: 6) {
            Text(title).type(.md, .medium).foregroundStyle(Theme.textPrimary)
            if let detail { Text(detail).type(.sm).foregroundStyle(Theme.textSecondary) }
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 32)
    }

    private func load() async {
        guard let community = chat.community else { return }
        failed = false
        do {
            found = try await session.api.mentions(serverId: community.id, username: chat.name(of: chat.me.id))
        } catch {
            failed = found == nil
        }
    }
}
