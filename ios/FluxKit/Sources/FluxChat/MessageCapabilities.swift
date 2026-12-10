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
    /// The links a reader can see (not one a spoiler hides), in the order they're drawn, for Copy
    /// link and Open link.
    public var links: [String] = []
    /// Those of them that show text instead of their address ([text](url)): Open link asks first,
    /// as the desktop's does (messageActions.tsx `linkMasked`).
    public var maskedLinks: Set<String> = []

    public init() {}

    /// - Parameters:
    ///   - inThread: the message is in a thread (threads don't nest).
    ///   - sticker: the message is a sticker, with no text to edit or copy.
    ///   - links: the links its text shows.
    ///   - maskedLinks: those of them it shows only as text.
    ///   - hasEmbeds: it shows link previews.
    public static func of(
        _ message: Message, me: String, isAdmin: Bool, inThread: Bool, sticker: Bool, links: [String] = [],
        maskedLinks: Set<String> = [], hasEmbeds: Bool = false, following: Bool = false, now: Date = Date()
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
        caps.maskedLinks = maskedLinks.intersection(links)
        return caps
    }

    /// The links `blocks` draw that a reader can see without revealing a spoiler, in drawing order
    /// and each once, by the address a browser gives them (the desktop's menu reads the link's
    /// `href`): a link written out, and a masked link ([text](url)), by where it goes. `masked`
    /// holds those the text shows nowhere but as words, which ask before they open; an address
    /// the text also spells out is one the reader has seen.
    public static func shownLinks(_ blocks: [Markdown.Block]) -> (links: [String], masked: Set<String>) {
        var links: [String] = []
        var spelled = Set<String>()
        func add(_ address: String, masked: Bool) {
            let href = MarkdownLinks.webAddress(address) ?? address
            if !masked { spelled.insert(href) }
            if !links.contains(href) { links.append(href) }
        }
        func walk(_ nodes: [Markdown.Inline]) {
            for node in nodes {
                switch node {
                case .text(let text):
                    // A `<url>` is drawn as a link too, without its brackets.
                    for link in Links.find(text) { add(link.url, masked: false) }
                case .code, .spoiler:
                    // Code draws no links, and a hidden spoiler's aren't to be seen yet.
                    break
                case .strong(let c), .em(let c), .u(let c), .s(let c):
                    walk(c)
                case .link(let href, _, _, _):
                    // Its words, whatever they hold, are drawn as this one link.
                    add(href, masked: true)
                }
            }
        }
        func walk(_ list: Markdown.List) {
            for item in list.items {
                walk(item.children)
                item.lists.forEach(walk)
            }
        }
        func walk(_ blocks: [Markdown.Block]) {
            for block in blocks {
                switch block {
                case .paragraph(let c), .heading(_, let c), .subtext(let c): walk(c)
                case .list(let list): walk(list)
                case .quote(let children): walk(children)
                case .code: break
                }
            }
        }
        walk(blocks)
        return (links, Set(links).subtracting(spelled))
    }

    /// The text Copy text copies, as the desktop's does: a forward's original, else the message's.
    public static func copyText(_ message: Message) -> String {
        message.forward?.content ?? message.content
    }
}
