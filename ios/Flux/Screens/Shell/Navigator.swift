import FluxProtocol
import Observation
import SwiftUI

/// Where the app is. Four tabs (Home, Channels, Messages, You), and over them a stack of screens
/// pushed full width: a channel, a thread from it, the mentions. Back (the header's chevron or a swipe
/// from the left edge) pops one. Search, a person's card and a room's sheet open over everything.
@MainActor
@Observable
final class Navigator {
    /// A pushed screen.
    enum Route: Hashable {
        /// A channel or a thread (a thread is a channel of its own), by id.
        case channel(String)
        /// A thread being started from a channel's message: it exists once it is written in.
        case newThread(Message)
        /// The messages that mention you.
        case mentions
        /// A direct conversation, by id (notes to yourself among them).
        case dm(String)
        /// The list of direct conversations, pushed (a shell whose Messages isn't a tab).
        case messages

        static func == (a: Route, b: Route) -> Bool {
            switch (a, b) {
            case let (.channel(x), .channel(y)): x == y
            case let (.newThread(x), .newThread(y)): x.id == y.id
            case (.mentions, .mentions): true
            case let (.dm(x), .dm(y)): x == y
            case (.messages, .messages): true
            default: false
            }
        }

        func hash(into hasher: inout Hasher) {
            switch self {
            case .channel(let id):
                hasher.combine(0)
                hasher.combine(id)
            case .newThread(let message):
                hasher.combine(1)
                hasher.combine(message.id)
            case .mentions:
                hasher.combine(2)
            case .dm(let id):
                hasher.combine(3)
                hasher.combine(id)
            case .messages:
                hasher.combine(4)
            }
        }
    }

    enum Tab {
        case home
        case channels
        case messages
        case you
    }

    var path: [Route] = []
    var tab = Tab.home
    var searching = false
    /// Whose card is open.
    var person: String?
    /// The room whose sheet is open (who is in it), by id.
    var room: String?
    /// The composer takes the keyboard when the place opens (Reply in thread).
    var focusComposer = false
    /// The room Join was tapped on, for the phone's voice to take up (`VoiceSupport`).
    var joining: String?

    /// The channel or thread in front, if one is.
    var openChannelId: String? {
        if case .channel(let id)? = path.last { return id }
        return nil
    }

    /// Opens a channel or thread from Home, a notification or search: it alone over Home.
    func open(_ channelId: String, focus: Bool = false) {
        focusComposer = focus
        searching = false
        tab = .home
        path = [.channel(channelId)]
    }

    /// Opens a channel or thread over what is in front (a thread from its channel, a mention from
    /// the list), so back comes here again.
    func push(_ channelId: String, focus: Bool = false) {
        focusComposer = focus
        path.append(.channel(channelId))
    }

    /// Another channel in the same place, from the header's menu: no slide, as a switch.
    func switchTo(_ channelId: String) {
        guard openChannelId != channelId else { return }
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            if path.isEmpty { path = [.channel(channelId)] } else { path[path.count - 1] = .channel(channelId) }
        }
    }

    /// The thread just started takes the place of the screen that started it.
    func replaceTop(with channelId: String) {
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            if path.isEmpty { path = [.channel(channelId)] } else { path[path.count - 1] = .channel(channelId) }
        }
    }

    /// Replying to a channel's message goes into its thread, started from it if it has none, with
    /// the composer ready, as on the desktop.
    func replyInThread(to message: Message, thread: ChatThread?) {
        if let thread {
            push(thread.id, focus: true)
        } else {
            focusComposer = true
            path.append(.newThread(message))
        }
    }

    func showMentions() {
        path.append(.mentions)
    }

    /// A direct conversation over what is in front (the Messages tab, a person's card).
    func openDM(_ dmChannelId: String) {
        searching = false
        path.append(.dm(dmChannelId))
    }

    /// The list of direct conversations, pushed over what is in front.
    func showMessages() {
        searching = false
        path.append(.messages)
    }

    /// A direct conversation from a notification: it alone over the Messages tab.
    func showDM(_ dmChannelId: String) {
        searching = false
        tab = .messages
        path = [.dm(dmChannelId)]
    }

    /// A screen's slide over another (search): quick, settling without a bounce, as a push moves.
    static let slide = Animation.spring(response: 0.34, dampingFraction: 1)

    func back() {
        dismissKeyboard()
        if !path.isEmpty { path.removeLast() }
    }

    func select(_ tab: Tab) {
        dismissKeyboard()
        self.tab = tab
    }

    private func dismissKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
}
