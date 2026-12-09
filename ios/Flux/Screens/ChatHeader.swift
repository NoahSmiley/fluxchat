import FluxChat
import FluxProtocol
import SwiftUI

/// The conversation's header (the desktop's 48px `conv-header`): the drawer's menu (a thread's back
/// arrow) at the left, the name in the header's semibold, and search and the members at the right.
/// A thread says where it hangs ("in general") after its name, muted, as the desktop's does.
struct ChatHeader: View {
    let title: String
    /// A thread's: its mark before the name, its channel after it, and a back arrow to it.
    var thread: (channel: String, channelId: String, archived: Bool)?
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav

    var body: some View {
        HStack(spacing: 4) {
            if let thread {
                Button { nav.open(thread.channelId) } label: { IconView(icon: .back, size: 20) }
                    .buttonStyle(IconButtonStyle())
                    .accessibilityLabel("Back to \(thread.channel)")
                    .accessibilityIdentifier("thread-back")
            } else {
                Button { nav.show(.drawer) } label: {
                    IconView(icon: .menu, size: 20)
                        .overlay(alignment: .topTrailing) {
                            if mentionsElsewhere > 0 {
                                Badge(count: mentionsElsewhere, tone: .mention)
                                    .scaleEffect(0.85)
                                    .offset(x: 10, y: -9)
                            }
                        }
                }
                .buttonStyle(IconButtonStyle())
                .accessibilityLabel(mentionsElsewhere > 0 ? "Channels, \(mentionsElsewhere) mentions" : "Channels")
                .accessibilityIdentifier("open-drawer")
            }
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                if thread != nil {
                    IconView(icon: .thread, size: 16)
                        .foregroundStyle(Theme.textMuted)
                        .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
                }
                Text(title)
                    .type(.lg, .semibold)
                    .foregroundStyle(Theme.textPrimary)
                    .lineLimit(1)
                    .layoutPriority(1)
                if let thread {
                    Text("in \(thread.channel)")
                        .type(.sm)
                        .foregroundStyle(Theme.textMuted)
                        .lineLimit(1)
                    if thread.archived {
                        Badge(label: "Archived")
                    }
                }
            }
            .padding(.leading, thread == nil ? 2 : 0)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 4)
            Button { nav.searching = true } label: { IconView(icon: .search, size: 20) }
                .buttonStyle(IconButtonStyle())
                .accessibilityLabel("Search")
                .accessibilityIdentifier("search")
            Button { nav.show(.members) } label: { IconView(icon: .members, size: 20) }
                .buttonStyle(IconButtonStyle())
                .accessibilityLabel("Members")
                .accessibilityIdentifier("open-members")
        }
        .padding(.horizontal, 4)
        .frame(height: Theme.headerHeight)
        .background(Theme.bgPrimary)
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
    }

    /// Mentions waiting in other channels and threads, said on the menu as Discord says them.
    private var mentionsElsewhere: Int {
        let here = nav.place?.channelId
        return chat.readStates.values.filter { $0.channelId != here }.reduce(0) { $0 + $1.mentions }
    }
}
