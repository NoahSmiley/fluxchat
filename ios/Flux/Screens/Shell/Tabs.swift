import FluxChat
import FluxProtocol
import SwiftUI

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

// MARK: - Mentions

/// The messages that mention you, newest first, as the desktop's search finds them
/// ("mentions:" you), opened from Home's @; a tap opens the message's channel in Home, or its
/// thread over Home.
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
                                Button { nav.open(message.channelId) } label: {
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
