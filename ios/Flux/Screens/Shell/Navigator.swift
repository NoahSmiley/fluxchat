import FluxChat
import FluxProtocol
import Observation
import SwiftUI

/// Where the app is. Home is the chat: one channel at a time, switched in place from the channel
/// bar's menu. Over Home, screens are pushed full width: a thread, your mentions, the direct
/// messages and a conversation, You. Back (a header's chevron or a swipe from the left edge) pops
/// one. Search, a person's card and a room's sheet open over everything.
@MainActor
@Observable
final class Navigator {
    /// A pushed screen.
    enum Route: Hashable {
        /// A thread (a channel of its own), or a channel opened over another screen, by id.
        case channel(String)
        /// A thread being started from a channel's message: it exists once it is written in.
        case newThread(Message)
        /// The messages that mention you.
        case mentions
        /// A direct conversation, by id (notes to yourself among them).
        case dm(String)
        /// The list of direct conversations.
        case messages
        /// You: your card, your status and the settings.
        case you

        static func == (a: Route, b: Route) -> Bool {
            switch (a, b) {
            case let (.channel(x), .channel(y)): x == y
            case let (.newThread(x), .newThread(y)): x.id == y.id
            case let (.dm(x), .dm(y)): x == y
            case (.mentions, .mentions), (.messages, .messages), (.you, .you): true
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
            case .you:
                hasher.combine(5)
            }
        }
    }

    /// The channel Home shows.
    var channel: String?
    var path: [Route] = []
    var searching = false
    /// Whose card is open.
    var person: String?
    /// The room whose sheet is open (who is in it), by id.
    var room: String?
    /// The composer takes the keyboard when the place opens (Reply in thread).
    var focusComposer = false
    /// The room Join was tapped on, for the phone's voice to take up (`VoiceSupport`).
    var joining: String?
    /// The channel's threads or pins, asked for from Home's channel bar, for Home's chat to open.
    var chatPanel: ChatPanel?

    enum ChatPanel: Equatable {
        case threads
        case pins
    }
    /// What tells a channel from a thread, for `open`.
    @ObservationIgnored weak var chat: ChatStore?

    /// The channel or thread in front: the top of the stack, else Home's channel.
    var openChannelId: String? {
        if case .channel(let id)? = path.last { return id }
        return path.isEmpty ? channel : nil
    }

    /// Opens a channel or a thread from a notification, search or a mention: a channel as Home,
    /// a thread over its channel.
    func open(_ channelId: String, focus: Bool = false) {
        focusComposer = focus
        searching = false
        if let chat, chat.channel(channelId) == nil {
            // A thread (or one this phone doesn't list yet, from a notification): over its channel.
            if let parent = chat.thread(channelId)?.parentChannelId { show(parent) }
            path = [.channel(channelId)]
        } else {
            show(channelId)
            path = []
        }
    }

    /// Opens a thread over what is in front, so back comes here again.
    func push(_ channelId: String, focus: Bool = false) {
        focusComposer = focus
        path.append(.channel(channelId))
    }

    /// Another channel from the channel bar's menu: Home's chat swaps in place; a thread pushes.
    func switchTo(_ channelId: String) {
        if let chat, chat.channel(channelId) == nil {
            push(channelId)
        } else {
            withAnimation(Self.swap) { show(channelId) }
        }
    }

    /// Home shows the channel, and opens on it next time.
    func show(_ channelId: String) {
        channel = channelId
        UserDefaults.standard.set(channelId, forKey: Self.lastChannelKey)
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

    func showMentions() { path.append(.mentions) }
    func showYou() { path.append(.you) }

    /// A direct conversation over what is in front (the Messages list, a person's card).
    func openDM(_ dmChannelId: String) {
        searching = false
        path.append(.dm(dmChannelId))
    }

    /// The list of direct conversations, pushed over what is in front.
    func showMessages() {
        searching = false
        path.append(.messages)
    }

    /// A direct conversation from a notification: it alone over Home.
    func showDM(_ dmChannelId: String) {
        searching = false
        path = [.dm(dmChannelId)]
    }

    /// A screen's slide over another (search): quick, settling without a bounce, as a push moves.
    static let slide = Animation.spring(response: 0.34, dampingFraction: 1)
    /// A channel swapping in Home: the desktop's fade (`ui-fade-in`, --dur-2 and --ease-out).
    static let swap = Animation.timingCurve(0.16, 1, 0.3, 1, duration: 0.15)

    /// The channel Home showed last, which the app opens on.
    static let lastChannelKey = "FluxLastChannel"

    func back() {
        dismissKeyboard()
        if !path.isEmpty { path.removeLast() }
    }

    private func dismissKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
}
