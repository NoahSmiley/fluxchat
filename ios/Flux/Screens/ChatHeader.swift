import FluxChat
import FluxProtocol
import SwiftUI

/// The conversation's header: the chevron back, the channel's name in semibold with a chevron that
/// opens the channel menu (a blue dot beside it while you're mentioned elsewhere), and on the
/// right the faces of who is on with how many, which open the people sheet. A thread shows its
/// mark before its name and where it hangs ("in general") after it, as the desktop's does.
struct ChatHeader: View {
    let title: String
    /// A thread's: its mark before the name, its channel after it.
    var thread: (channel: String, channelId: String, archived: Bool)?
    var menuOpen = false
    /// What the name does: opens the channel menu. Nil where there is none (a thread being started).
    var openMenu: (() -> Void)?
    var openPeople: (() -> Void)?
    /// What the chat adds on the right of the faces (ChatHeaderExtras: threads, pins, following).
    var extras: AnyView?
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav

    var body: some View {
        HStack(spacing: 4) {
            BackButton { nav.back() }
            Button { openMenu?() } label: { name }
                .buttonStyle(.plain)
                .allowsHitTesting(openMenu != nil)
                .layoutPriority(1)
                .accessibilityLabel(thread.map { "\(title), thread in \($0.channel)" } ?? title)
                .accessibilityHint(openMenu == nil ? "" : "Switch channel")
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("channel-menu")
            Spacer(minLength: 8)
            if let openPeople { faces(openPeople) }
            extras
        }
        .padding(.leading, 4)
        .padding(.trailing, 12)
        .frame(height: Theme.headerHeight)
        .background(Theme.bgPrimary)
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
    }

    /// The name, and for a thread where it hangs while that fits beside it.
    private var name: some View {
        ViewThatFits(in: .horizontal) {
            nameLine(saysWhere: true)
            nameLine(saysWhere: false)
        }
    }

    private func nameLine(saysWhere: Bool) -> some View {
        HStack(alignment: .center, spacing: 6) {
            if thread != nil {
                IconView(icon: .thread, size: 16).foregroundStyle(Theme.textMuted)
            }
            Text(title)
                .type(size: 15, leading: 22, .semibold)
                .foregroundStyle(Theme.textPrimary)
                .lineLimit(1)
                .layoutPriority(1)
            if let thread {
                if saysWhere {
                    Text("in \(thread.channel)")
                        .type(.sm)
                        .foregroundStyle(Theme.textMuted)
                        .lineLimit(1)
                        .fixedSize()
                }
                if thread.archived { Badge(label: "Archived") }
            }
            if openMenu != nil {
                IconView(icon: .chevronDown, size: 14)
                    .foregroundStyle(menuOpen ? Theme.textPrimary : Theme.textSecondary)
                    .rotationEffect(.degrees(menuOpen ? 180 : 0))
                if mentionsElsewhere > 0 {
                    Circle().fill(Theme.mention).frame(width: 8, height: 8).padding(.leading, 2)
                        .accessibilityLabel("Mentioned elsewhere")
                        .transition(.pop)
                }
            }
        }
        .frame(height: 44)
        .contentShape(Rectangle())
    }

    /// Up to four faces of who is on (not you), then how many are on.
    private func faces(_ open: @escaping () -> Void) -> some View {
        let on = MemberEntry.ordered(chat).filter(\.online)
        return Button(action: open) {
            let shown = Array(on.filter { !$0.isMe }.prefix(4))
            HStack(spacing: 6) {
                HStack(spacing: -7) {
                    // Someone coming on scales up into their place as the others slide over.
                    ForEach(shown) { person in
                        Avatar(name: person.member.displayName, url: person.member.image, size: 26)
                            .padding(2)
                            .background(Circle().fill(Theme.bgPrimary))
                            .transition(.face)
                    }
                }
                .animation(Motion.move, value: shown.map(\.id))
                Text("\(on.count)")
                    .type(size: 13, leading: 16, .semibold)
                    .monospacedDigit()
                    .foregroundStyle(Theme.textSecondary)
                    .rolling(on.count)
            }
            .frame(height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // The name gives way first.
        .fixedSize()
        .accessibilityLabel("\(on.count) \(on.count == 1 ? "person" : "people") on")
        .accessibilityIdentifier("people")
    }

    /// Mentions waiting in other channels and threads.
    private var mentionsElsewhere: Int {
        let here = nav.openChannelId
        return chat.readStates.values.filter { $0.channelId != here }.reduce(0) { $0 + $1.mentions }
    }
}
