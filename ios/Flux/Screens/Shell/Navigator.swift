import FluxProtocol
import Observation
import SwiftUI

/// Where the app is, as Discord's phone app lays it out: one conversation in the middle, the
/// community's channels in a drawer to its left (swipe right, or the header's menu), its members
/// to its right (swipe left), and a bar of Home, Mentions and You under the drawer. Search and a
/// person's card open over all of it.
@MainActor
@Observable
final class Navigator {
    /// What the middle column shows.
    enum Place: Equatable {
        /// A channel or a thread (a thread is a channel of its own), by id.
        case channel(String)
        /// A thread being started from a channel's message: it exists once it is written in.
        case newThread(Message)

        var channelId: String? {
            if case .channel(let id) = self { return id }
            return nil
        }
    }

    /// Which column is in front: the drawer, the conversation or the members.
    enum Panel {
        case drawer
        case chat
        case members
    }

    enum Tab {
        case home
        case mentions
        case you
    }

    /// The drawer's rail: the community, or direct messages (on the desktop for now).
    enum Rail {
        case community
        case directMessages
    }

    var place: Place?
    var panel = Panel.drawer
    var tab = Tab.home
    var rail = Rail.community
    var searching = false
    /// Whose card is open.
    var person: String?
    /// The composer takes the keyboard when the place opens (Reply in thread).
    var focusComposer = false

    /// Opens a channel or thread in the middle, in front.
    func open(_ channelId: String, focus: Bool = false) {
        place = .channel(channelId)
        focusComposer = focus
        tab = .home
        rail = .community
        searching = false
        show(.chat)
        UserDefaults.standard.set(channelId, forKey: Self.lastPlaceKey)
    }

    /// Replying to a channel's message goes into its thread, started from it if it has none, with
    /// the composer ready, as on the desktop.
    func replyInThread(to message: Message, thread: ChatThread?) {
        if let thread {
            open(thread.id, focus: true)
        } else {
            place = .newThread(message)
            focusComposer = true
            show(.chat)
        }
    }

    func show(_ panel: Panel) {
        if panel != .chat { dismissKeyboard() }
        withAnimation(Self.slide) { self.panel = panel }
    }

    func select(_ tab: Tab) {
        dismissKeyboard()
        self.tab = tab
        if tab == .home, panel != .drawer { show(.drawer) }
    }

    /// The columns' slide: quick, settling without a bounce, as a native drawer moves.
    static let slide = Animation.spring(response: 0.32, dampingFraction: 1)

    /// The channel or thread opened last, which the app comes back to.
    static let lastPlaceKey = "FluxLastPlace"

    static func forgetLastPlace() {
        UserDefaults.standard.removeObject(forKey: lastPlaceKey)
    }

    private func dismissKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
}
