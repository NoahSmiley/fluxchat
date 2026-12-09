import FluxChat
import FluxProtocol
import SwiftUI

/// The channel menu, from the channel bar's name on Home (or a thread's header): a field to find a
/// channel by name, the rooms with who is in them and Create room, then the channels under their
/// categories, the open one checked and the ones with something new marked. A channel switches
/// Home's chat to it in place; a thread opens over it.
struct ChannelSwitcher: View {
    let current: String
    let close: () -> Void
    @Environment(Navigator.self) private var nav
    @State private var query = ""

    var body: some View {
        VStack(spacing: 0) {
            ChannelFind(query: $query)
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

    private var list: some View {
        ChannelList(style: .menu, current: current, query: query, pick: { id in
            close()
            nav.switchTo(id)
        }, leaving: close)
        .padding(.top, 4)
    }
}
