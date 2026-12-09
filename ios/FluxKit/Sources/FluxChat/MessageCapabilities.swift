import Foundation
import FluxProtocol

/// What can be done with a message, by the desktop's rules (MessageList.tsx `capsFor`,
/// messageActions.tsx), worked out in one place so the long-press sheet, the swipe and the
/// screen reader's actions agree.
public struct MessageCapabilities: Equatable, Sendable {
    public var canEdit = false
    public var canDelete = false
    public var hasText = false
    /// Admins pin and unpin; a thread's messages aren't pinned (pins are listed in the channel's header).
    public var canPin = false
    public var pinned = false
    /// Anyone who reads a message may forward it.
    public var canForward = true
    /// A channel's message can start a thread, or open the one it started: replying goes there.
    public var canThread = false
    public var hasThread = false
    public var followingThread = false
    /// The author takes the link previews away, for everyone.
    public var canRemoveEmbeds = false
    /// In a thread, a reply quotes inline.
    public var canReply = true
    /// A poll still open, which its author or an admin may end.
    public var canEndPoll = false
    /// The links a reader can see (not one a spoiler hides), for Copy link.
    public var links: [String] = []

    public init() {}

    /// - Parameters:
    ///   - inThread: the message is in a thread (threads don't nest).
    ///   - sticker: the message is a sticker, with no text to edit or copy.
    ///   - links: the links its text shows.
    ///   - hasEmbeds: it shows link previews.
    public static func of(
        _ message: Message, me: String, isAdmin: Bool, inThread: Bool, sticker: Bool, links: [String] = [],
        hasEmbeds: Bool = false, following: Bool = false, now: Date = Date()
    ) -> MessageCapabilities {
        var caps = MessageCapabilities()
        let own = message.senderId == me
        // A forward shows the original as it was; a poll's text is its question; a sticker has none.
        caps.canEdit = own && message.forward == nil && message.poll == nil && !sticker
        caps.canDelete = own || isAdmin
        let text = message.forward?.content ?? message.content
        caps.hasText = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !sticker
        caps.canPin = isAdmin && !inThread
        caps.pinned = message.pinnedAt != nil
        caps.canThread = !inThread
        caps.canReply = inThread
        caps.hasThread = message.thread != nil
        caps.followingThread = caps.hasThread && following
        caps.canRemoveEmbeds = own && hasEmbeds && !message.suppressEmbeds && message.forward == nil
        if let poll = message.poll {
            caps.canEndPoll = (own || isAdmin) && !PollText.isOver(poll, now: now)
        }
        caps.links = links
        return caps
    }

    /// The text Copy text copies, as the desktop's does: a forward's original, else the message's.
    public static func copyText(_ message: Message) -> String {
        message.forward?.content ?? message.content
    }
}
