import FluxProtocol
import Observation
import SwiftUI

/// Where the app is: two screens, each the phone's whole width, side by side as the desktop sets
/// its chat beside its sidebar and rail. The conversation is first, and the app opens on it. The
/// channels are to its right (a swipe left, or the header's channels button), with the rail of
/// people along the very right edge as on the desktop, and the bar of Home, Mentions and You under
/// them; a swipe right, or a channel, goes back. Search and a person's card open over both.
@MainActor
@Observable
final class Navigator {
    /// What the conversation shows.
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

    /// Which screen is in front: the conversation, or the channels with the rail.
    enum Panel {
        case chat
        case channels
    }

    enum Tab {
        case home
        case mentions
        case you
    }

    /// The channels screen's rail: the community, or direct messages (on the desktop for now).
    enum Rail {
        case community
        case directMessages
    }

    var place: Place?
    var panel = Panel.chat
    var tab = Tab.home
    var rail = Rail.community
    var searching = false
    /// Whose card is open.
    var person: String?
    /// The composer takes the keyboard when the place opens (Reply in thread).
    var focusComposer = false

    /// Opens a channel or thread in the conversation, and the conversation in front.
    func open(_ channelId: String, focus: Bool = false) {
        place = .channel(channelId)
        focusComposer = focus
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
        // Back on the channels it is the channels, not the page last left on the bar.
        if panel == .channels { tab = .home }
        withAnimation(Self.slide) { self.panel = panel }
    }

    func select(_ tab: Tab) {
        dismissKeyboard()
        self.tab = tab
    }

    /// The screens' slide: quick, settling without a bounce, as a pushed screen moves.
    static let slide = Animation.spring(response: 0.34, dampingFraction: 1)

    /// The channel or thread opened last, which the app comes back to.
    static let lastPlaceKey = "FluxLastPlace"

    static func forgetLastPlace() {
        UserDefaults.standard.removeObject(forKey: lastPlaceKey)
    }

    private func dismissKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
}
