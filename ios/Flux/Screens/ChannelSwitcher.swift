import FluxChat
import FluxProtocol
import SwiftUI

/// The channel menu, from the channel bar's name on Home (or a thread's header): a field to find a
/// channel by name, the rooms with who is in them and Create room, then the channels under their
/// categories, the open one checked and the ones with something new marked. A channel switches
/// Home's chat to it in place; a thread opens over it.
struct ChannelSwitcher: View {
    let current: String
    /// Whether it shows: Home keeps it in place, hidden, and each opening starts as a new one
    /// would, with no name typed and the list at its top.
    var open = true
    let close: () -> Void
    @Environment(Navigator.self) private var nav
    @State private var query = ""
    private static let top = "channel-switcher-top"
    /// The list's own height, once laid out: the card is as tall as it, up to the room there is.
    /// It starts from the last opening's, so the card opens at its height rather than settling.
    @State private var listHeight: CGFloat? = Self.lastHeight
    @MainActor private static var lastHeight: CGFloat?

    var body: some View {
        ScrollViewReader { scroller in
            VStack(spacing: 0) {
                ChannelFind(query: $query)
                    // Hidden, it can't take the keyboard: coming back to Home from a screen pushed
                    // over it, UIKit gave the keyboard back to the field typed in last.
                    .disabled(!open)
                // One list, scrolling when it doesn't fit. (A ViewThatFits held two, and measured
                // the whole first one on every layout, each frame of the menu's and the chat's
                // fades.)
                ScrollView {
                    list.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                        listHeight = height
                        Self.lastHeight = height
                    }
                    .id(Self.top)
                }
                .scrollBounceBehavior(.basedOnSize)
                .scrollDismissesKeyboard(.immediately)
                .frame(maxHeight: listHeight ?? .infinity)
                // Hidden, its rows change at once: nothing animates where nobody sees it.
                .transaction { transaction in
                    if !open {
                        transaction.animation = nil
                        transaction.disablesAnimations = true
                    }
                }
            }
            // Hidden, it starts again: the find field lets the keyboard go, as it did when the
            // menu went away, nothing is typed, and the list is at its top. (Its scroll isn't
            // watched: that redrew the menu on every frame of a scroll.)
            .onChange(of: open) { _, open in
                guard !open else { return }
                UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                if !query.isEmpty { query = "" }
                scroller.scrollTo(Self.top, anchor: .top)
            }
        }
        .padding(.vertical, 10)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLarge).fill(Theme.bgTertiary))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLarge).strokeBorder(Theme.border))
        .shadow(color: .black.opacity(0.5), radius: 20, y: 16)
        .padding(.horizontal, 8)
        .accessibilityElement(children: .contain)
        // Hidden in Home, its rows are out of reach; the card, which stays an element, takes
        // another name, so "the menu is open" means it is.
        .accessibilityIdentifier(open ? "channel-switcher" : "channel-switcher-hidden")
    }

    private var list: some View {
        ChannelList(current: current, query: query, pick: { id in
            close()
            nav.switchTo(id)
        }, leaving: close)
        .equatable()
        .padding(.top, 4)
    }
}
