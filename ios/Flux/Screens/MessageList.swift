import FluxChat
import FluxProtocol
import SwiftUI
import UIKit

struct ChatRow: Identifiable, Equatable {
    enum Kind: Equatable {
        /// The channel's beginning: said once the server has said there is nothing older.
        case start(String)
        case loadingOlder
        case olderFailed
        case day(String)
        /// Where the messages you haven't read begin ("New").
        case unread
        case message(MessageRowModel)
        /// A thread's top: the message it started from, as it reads in the channel (nil once deleted).
        case starter(MessageRowModel?)
        /// A direct conversation's beginning (Screens/DMs).
        case conversationStart(ConversationStartModel)
    }

    let id: String
    let kind: Kind

    static let unreadId = "unread"
}

/// A message as its text reads: worked out once per message and kept, not on every redraw.
struct ParsedMessage: Equatable {
    let reply: ReplyQuote?
    let blocks: [Markdown.Block]
    let emojiOnly: Bool
    let mentionsMe: Bool
    /// The links that get embeds: outside code, not written `<url>`, at most five, and none a
    /// spoiler hides.
    let links: [String]
    /// The links anyone can see without revealing a spoiler: only their embeds show.
    let visibleLinks: Set<String>
    /// `<sticker:ID>`: the message is that sticker.
    let sticker: String?
    /// A forwarded message's own text.
    let forwardBlocks: [Markdown.Block]
    /// The text is one link and nothing else: an embed that stands in for it hides it.
    let linkOnly: Bool
}

struct MessageRowModel: Equatable {
    let message: Message
    /// First of its group: the avatar, name and time.
    let head: Bool
    /// Right under a day divider, which already spaces it.
    let afterDivider: Bool
    /// As the community shows them: their nickname here, else their username.
    let author: String
    let avatar: String?
    let time: String
    let reactions: [ReactionGroup]
    let me: String
    /// Each attachment's address. Rows live in cells, which the screen's environment doesn't
    /// reach, so they get what they need in here.
    let files: [AttachmentFile]
    let parsed: ParsedMessage
    /// The picture of whoever a reply quotes.
    let replyAvatar: String?
    let body: BodyContext
    /// The server's embeds, laid out; nil until it has unfurled the message's links.
    let embeds: [EmbedLayout]?
    let media: RowMedia
    let sticker: StickerArt?
    /// A forwarded message's files, and who wrote it, where and when.
    let forwardFiles: [AttachmentFile]
    let forwardSource: String
    /// The thread it started: the card under it.
    var thread: ThreadCardModel?
    /// Its actions sheet is open: the row keeps the pressed tint, as the desktop's keeps its hover.
    var highlighted = false
    /// False for a thread's starter at its top, which has no actions there.
    var interactive = true
    /// The reply quote's author as the community shows them (their nickname here).
    var replyAuthorName: String?
    /// Who pinned it, as the community shows them; nil while it isn't pinned.
    var pinnedBy: String?
    /// It is collecting replies in the channel: it offers Continue in a thread.
    var nudge = false
    /// Just jumped to (a search result, a pin, a reply's quote): marked for a moment.
    var flashed = false
    /// It mentions you, and isn't your own (your own @everyone doesn't).
    var mentionsMe = false
    /// A poll you may end: your own, or any as an admin.
    var canEndPoll = false
    /// The poll's voters by name, for who chose each answer.
    var voterNames: [String: String] = [:]

    /// An embed stands in for the link the text is made of, as on the desktop: the text hides.
    @MainActor
    var embedStandsIn: Bool {
        guard parsed.linkOnly, !message.suppressEmbeds else { return false }
        if let embeds { return embeds.count == 1 && embeds[0].replacesLink }
        guard parsed.links.count == 1 else { return false }
        return media.previews.layout(parsed.links[0])?.replacesLink == true
    }

    var showsEmbeds: Bool {
        guard !message.suppressEmbeds else { return false }
        if let embeds { return !embeds.isEmpty }
        return !parsed.links.isEmpty
    }
}

struct AttachmentFile: Identifiable, Equatable {
    let attachment: Attachment
    let url: URL

    var id: String { attachment.id }
}

@MainActor
struct MessageListActions {
    var reachedOldest: () -> Void = {}
    var openActions: (Message) -> Void = { _ in }
    var toggleReaction: (String, Message) -> Void = { _, _ in }
    var view: (Viewing) -> Void = { _ in }
    var openFile: (AttachmentFile) -> Void = { _ in }
    var vote: ([Int], Message) -> Void = { _, _ in }
    var openThread: (String) -> Void = { _ in }
    /// A tap on a reply's quote: the message it answers.
    var openReply: (Message) -> Void = { _ in }
    /// Swiped, or Continue in a thread: replying, by the screen's rule.
    var reply: (Message) -> Void = { _ in }
    var continueInThread: (Message) -> Void = { _ in }
    /// A long press on a reaction: who reacted.
    var showReactors: (Message, String) -> Void = { _, _ in }
    /// Their face or name: their card.
    var openPerson: (String) -> Void = { _ in }
    var endPoll: (Message) -> Void = { _ in }
    /// Its time is up and its results haven't come.
    var refreshPoll: (Message) -> Void = { _ in }
    /// A masked link, which asks before it opens.
    var confirmLink: (URL) -> Void = { _ in }
}

/// The card under a message that started a thread (ThreadLine.tsx).
struct ThreadCardModel: Equatable {
    struct Face: Equatable {
        let name: String
        let image: String?
    }

    let id: String
    /// None when it is only the start of the message, which the card hangs right under.
    let name: String?
    let fullName: String
    let count: Int
    let faces: [Face]
    /// When the last message came: the clock today, else the day.
    let when: String?
    let archived: Bool
    /// Something new in it for you: the count takes the accent and the name its weight.
    let unread: Bool

    /// "12 messages", "1 message", "No messages yet".
    var countLabel: String {
        count == 0 ? "No messages yet" : "\(count) \(count == 1 ? "message" : "messages")"
    }

    /// The name a thread gets unless someone gives one: the first line of its message, past a
    /// reply's quote (threads.ts defaultThreadName).
    static func defaultName(_ content: String) -> String {
        let line = content.split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .first { !$0.isEmpty && !$0.hasPrefix(">") } ?? ""
        let flat = line.replacingOccurrences(of: "```[A-Za-z0-9_+-]*", with: "", options: .regularExpression)
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
        return flat.isEmpty ? "Thread" : String(flat.prefix(100)).trimmingCharacters(in: .whitespaces)
    }
}

/// Where the list is, as the screen's "Jump to present" needs it: at the newest message, or so
/// far back that jumping should be instant.
struct ListPosition: Equatable {
    var atBottom = true
    var far = false
}

/// The screen's hold on its list: scrolling it to a message or the newest, and where it was left.
@MainActor
final class MessageListProxy {
    fileprivate weak var controller: MessageListController?

    enum Place {
        /// Under the top of the screen (an unread divider, a restored spot).
        case top
        case center
    }

    func scrollToBottom(animated: Bool) { controller?.scrollToBottom(animated: animated) }

    /// Brings a row into view; false while it isn't in the list.
    @discardableResult
    func reveal(_ id: String, at place: Place = .center, animated: Bool = true) -> Bool {
        controller?.reveal(id, at: place, animated: animated) ?? false
    }

    /// The message at the top of the screen and how far it is scrolled past; nil at the newest.
    func spot() -> ScrollSpot? { controller?.spot() }
}

/// The list's layout: the plain list, except that a row deleted in an animated update slides out
/// to the leading side as it goes (its opacity down only at the end), while the rows around it
/// close over its place.
final class ChatListLayout: UICollectionViewCompositionalLayout {
    private var deleted: Set<IndexPath> = []

    convenience init(list: UICollectionLayoutListConfiguration) {
        self.init { _, environment in NSCollectionLayoutSection.list(using: list, layoutEnvironment: environment) }
    }

    override func prepare(forCollectionViewUpdates updateItems: [UICollectionViewUpdateItem]) {
        super.prepare(forCollectionViewUpdates: updateItems)
        deleted = Set(updateItems.compactMap { $0.updateAction == .delete ? $0.indexPathBeforeUpdate : nil })
    }

    override func finalizeCollectionViewUpdates() {
        super.finalizeCollectionViewUpdates()
        deleted = []
    }

    override func finalLayoutAttributesForDisappearingItem(at itemIndexPath: IndexPath) -> UICollectionViewLayoutAttributes? {
        let attributes = super.finalLayoutAttributesForDisappearingItem(at: itemIndexPath)
        guard deleted.contains(itemIndexPath), let moved = attributes?.copy() as? UICollectionViewLayoutAttributes else { return attributes }
        moved.transform = CGAffineTransform(translationX: -Motion.Travel.pane, y: 0)
        moved.alpha = 0
        return moved
    }
}

/// The message list. A collection view drawn upside down, the way chat lists are built: it
/// starts at the newest message without measuring everything above it, rows above can change
/// height without moving what is on screen, and older pages land above it.
struct MessageList: UIViewControllerRepresentable {
    let rows: [ChatRow]
    let actions: MessageListActions
    var proxy: MessageListProxy?
    /// Where it opens: a spot left before, or a row brought under the top (the unread divider).
    var opening: Opening = .bottom
    var onPosition: (ListPosition) -> Void = { _ in }

    enum Opening: Equatable {
        case bottom
        case spot(ScrollSpot)
        case row(String)
    }

    func makeUIViewController(context: Context) -> MessageListController {
        let controller = MessageListController()
        controller.opening = opening
        proxy?.controller = controller
        return controller
    }

    func updateUIViewController(_ controller: MessageListController, context: Context) {
        proxy?.controller = controller
        controller.actions = actions
        controller.onPosition = onPosition
        // Until it has opened, where it opens follows what is known (the history may come later).
        if !controller.opened { controller.opening = opening }
        controller.show(rows)
    }
}

final class MessageListController: UIViewController, UICollectionViewDelegate, UIGestureRecognizerDelegate {
    var actions = MessageListActions()
    var onPosition: (ListPosition) -> Void = { _ in }
    var opening = MessageList.Opening.bottom
    private(set) var opened = false
    private var rows: [String: ChatRow] = [:]
    private var order: [String] = []
    private var collectionView: UICollectionView!
    private var dataSource: UICollectionViewDiffableDataSource<Int, String>!
    private var position = ListPosition()
    /// The swipe to reply: the row it moves, and the mark behind it.
    private var swiped: (id: String, cell: UICollectionViewCell)?
    private let replyMark = UIImageView(image: UIImage(named: Icon.reply.rawValue))
    private var swipeArmed = false

    override func viewDidLoad() {
        super.viewDidLoad()
        var list = UICollectionLayoutListConfiguration(appearance: .plain)
        list.showsSeparators = false
        list.backgroundColor = .clear
        collectionView = UICollectionView(frame: view.bounds, collectionViewLayout: ChatListLayout(list: list))
        collectionView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        collectionView.backgroundColor = .clear
        collectionView.transform = CGAffineTransform(scaleX: 1, y: -1)
        collectionView.allowsSelection = false
        collectionView.showsVerticalScrollIndicator = false
        collectionView.keyboardDismissMode = .onDrag
        collectionView.delegate = self
        view.addSubview(collectionView)

        // Swiping a message to the left replies to it, as Discord's list does.
        let swipe = UIPanGestureRecognizer(target: self, action: #selector(swiping(_:)))
        swipe.delegate = self
        collectionView.addGestureRecognizer(swipe)
        // The list scrolls once a swipe that isn't one to the left has been ruled out.
        collectionView.panGestureRecognizer.require(toFail: swipe)
        replyMark.tintColor = UIColor(Theme.textSecondary)
        replyMark.contentMode = .scaleAspectFit
        replyMark.alpha = 0
        replyMark.isAccessibilityElement = false
        collectionView.addSubview(replyMark)

        let registration = UICollectionView.CellRegistration<UICollectionViewCell, String> { [weak self] cell, _, id in
            guard let self, let row = self.rows[id] else { return }
            let actions = self.actions
            // Identity per row: a reused cell mustn't carry one message's state (a shown spoiler,
            // a playing video) to the next.
            cell.contentConfiguration = UIHostingConfiguration { ChatRowView(row: row, actions: actions).id(id) }
                .margins(.all, 0)
                .minSize(height: 0)
            cell.contentView.transform = CGAffineTransform(scaleX: 1, y: -1)
            cell.backgroundConfiguration = .clear()
        }
        dataSource = UICollectionViewDiffableDataSource(collectionView: collectionView) { collectionView, indexPath, id in
            collectionView.dequeueConfiguredReusableCell(using: registration, for: indexPath, item: id)
        }
    }

    func show(_ newRows: [ChatRow]) {
        loadViewIfNeeded()
        let previous = rows
        var seen = Set<String>()
        let unique = newRows.filter { seen.insert($0.id).inserted }
        rows = Dictionary(unique.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let ids = unique.map(\.id)

        let changed = ids.filter { previous[$0] != nil && previous[$0] != rows[$0] }
        // The same rows as before (the screen redrew for something else): nothing to apply. An
        // apply, even of the same rows, had the list fit every visible row to its content again.
        if ids == order, changed.isEmpty {
            openOnce()
            return
        }
        var snapshot = NSDiffableDataSourceSnapshot<Int, String>()
        snapshot.appendSections([0])
        snapshot.appendItems(ids)
        snapshot.reconfigureItems(changed)

        // Upside down, the bottom of the list is offset zero.
        let atBottom = collectionView.contentOffset.y <= 2
        let newerArrived = !order.isEmpty && order.first != ids.first
        let heightBefore = collectionView.contentSize.height
        let offsetBefore = collectionView.contentOffset.y
        // What arrived below while you were here, once the list has opened (upside down, the first
        // rows are the newest); a whole new list (another channel) isn't an arrival.
        var fresh = previous.isEmpty || !opened ? [] : Array(ids.prefix { previous[$0] == nil })
        if fresh.count == ids.count { fresh = [] }
        // A message or two deleted from what's on screen, and nothing new: each slides out to the
        // side as the messages around it close over its place. Anything else moves at once, as the
        // desktop's list does; only what arrived comes in, rising.
        let gone = Set(order).subtracting(ids)
        let visible = Set(collectionView.indexPathsForVisibleItems.compactMap { dataSource.itemIdentifier(for: $0) })
        if opened, !gone.isEmpty, gone.count <= 3, gone.isSubset(of: visible), Set(ids).isSubset(of: Set(order)), !Motion.reduced {
            UIView.animate(Motion.exit) { self.dataSource.apply(snapshot, animatingDifferences: true) }
        } else if opened, ids == order, !Motion.reduced {
            // Only what rows hold changed (a reaction, an edit, a pin, a thread's card): applied
            // with animations on, so what comes and goes inside a row moves on its own transition
            // (applied without them, SwiftUI takes its own as off too) and the row's new height
            // moves the rows around it rather than jumping them.
            UIView.animate(Motion.move) { self.dataSource.apply(snapshot, animatingDifferences: true) }
        } else {
            dataSource.apply(snapshot, animatingDifferences: false)
        }
        if atBottom, !fresh.isEmpty { rise(fresh) }
        if newerArrived && !atBottom {
            // Something arrived below while you read above: what you read stays where it was.
            collectionView.layoutIfNeeded()
            collectionView.contentOffset.y = offsetBefore + (collectionView.contentSize.height - heightBefore)
        }
        order = ids
        openOnce()
        #if DEBUG
        scrollForScreenshot()
        #endif
    }

    /// The first time there are messages: where the list was left, or the unread divider under
    /// the top when it is above the fold, else the newest.
    private func openOnce() {
        guard !opened, order.contains(where: { if case .message? = rows[$0]?.kind { true } else { false } }) else { return }
        switch opening {
        case .bottom:
            opened = true
        case .spot(let spot):
            collectionView.layoutIfNeeded()
            opened = restore(spot)
        case .row(let id):
            collectionView.layoutIfNeeded()
            opened = true
            guard let path = dataSource.indexPath(for: id) else { break }
            // Only when it is above what the newest screenful shows.
            if let frame = collectionView.layoutAttributesForItem(at: path)?.frame, frame.maxY > collectionView.bounds.height - 24 {
                _ = reveal(id, at: .top, animated: false)
            }
        }
        report()
    }

    func scrollToBottom(animated: Bool) {
        collectionView.setContentOffset(CGPoint(x: 0, y: -collectionView.adjustedContentInset.top), animated: animated)
    }

    func reveal(_ id: String, at place: MessageListProxy.Place, animated: Bool) -> Bool {
        guard let path = dataSource.indexPath(for: id) else { return false }
        // Upside down, the list's bottom is the screen's top.
        collectionView.scrollToItem(at: path, at: place == .top ? .bottom : .centeredVertically, animated: animated)
        if place == .top, !animated {
            collectionView.layoutIfNeeded()
            let limit = max(0, collectionView.contentSize.height - collectionView.bounds.height)
            collectionView.contentOffset.y = min(limit, collectionView.contentOffset.y + 24)
        }
        return true
    }

    func spot() -> ScrollSpot? {
        guard collectionView.contentOffset.y > 2 else { return nil }
        let top = collectionView.contentOffset.y + collectionView.bounds.height
        let visible = collectionView.indexPathsForVisibleItems.compactMap { path -> (String, CGRect)? in
            guard let id = dataSource.itemIdentifier(for: path), case .message? = rows[id]?.kind,
                  let frame = collectionView.layoutAttributesForItem(at: path)?.frame, frame.minY < top else { return nil }
            return (id, frame)
        }
        guard let highest = visible.max(by: { $0.1.maxY < $1.1.maxY }) else { return nil }
        return ScrollSpot(messageId: highest.0, offset: Double(highest.1.maxY - top))
    }

    private func restore(_ spot: ScrollSpot) -> Bool {
        guard let path = dataSource.indexPath(for: spot.messageId) else { return false }
        collectionView.scrollToItem(at: path, at: .bottom, animated: false)
        collectionView.layoutIfNeeded()
        guard let frame = collectionView.layoutAttributesForItem(at: path)?.frame else { return true }
        let limit = max(0, collectionView.contentSize.height - collectionView.bounds.height)
        collectionView.contentOffset.y = min(limit, max(0, frame.maxY - CGFloat(spot.offset) - collectionView.bounds.height))
        return true
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        report()
    }

    private func report() {
        let offset = collectionView.contentOffset.y
        let next = ListPosition(atBottom: offset <= 24, far: offset > collectionView.bounds.height * 2)
        guard next != position else { return }
        position = next
        let onPosition = onPosition
        // Out of the update that scrolled: the screen's state changes after it.
        DispatchQueue.main.async { onPosition(next) }
    }

    // MARK: The swipe to reply

    func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
        guard let pan = gesture as? UIPanGestureRecognizer, pan.view === collectionView else { return true }
        let velocity = pan.velocity(in: collectionView)
        // Mostly leftward: the list's own scroll and the back swipe from the left edge keep theirs.
        guard velocity.x < 0, abs(velocity.x) > abs(velocity.y) * 1.6 else { return false }
        // Code and the files' tray scroll sideways themselves.
        var view = collectionView.hitTest(pan.location(in: collectionView), with: nil)
        while let current = view, current !== collectionView {
            if let scroller = current as? UIScrollView, scroller.contentSize.width > scroller.bounds.width + 1 { return false }
            view = current.superview
        }
        return true
    }

    @objc private func swiping(_ pan: UIPanGestureRecognizer) {
        switch pan.state {
        case .began:
            let point = pan.location(in: collectionView)
            guard let path = collectionView.indexPathForItem(at: point), let id = dataSource.itemIdentifier(for: path),
                  case .message(let model)? = rows[id]?.kind, model.interactive,
                  let cell = collectionView.cellForItem(at: path) else { return }
            swiped = (id, cell)
            swipeArmed = false
            replyMark.frame = CGRect(x: collectionView.bounds.width - 40, y: cell.frame.midY - 11, width: 22, height: 22)
            replyMark.transform = CGAffineTransform(scaleX: 1, y: -1)
        case .changed:
            guard let swiped else { return }
            let distance = min(0, pan.translation(in: collectionView).x)
            // It follows the finger, then resists past the point where letting go replies.
            let moved = distance > -64 ? distance : -64 + (distance + 64) * 0.25
            swiped.cell.contentView.transform = CGAffineTransform(scaleX: 1, y: -1).translatedBy(x: moved, y: 0)
            replyMark.alpha = min(1, -moved / 64)
            let armed = moved <= -60
            if armed != swipeArmed {
                swipeArmed = armed
                if armed { UIImpactFeedbackGenerator(style: .medium).impactOccurred() }
                replyMark.tintColor = UIColor(armed ? Theme.accent : Theme.textSecondary)
            }
        case .ended, .cancelled, .failed:
            guard let swiped else { return }
            let reply = pan.state == .ended && swipeArmed
            UIView.animate(withDuration: 0.22, delay: 0, options: .curveEaseOut) {
                swiped.cell.contentView.transform = CGAffineTransform(scaleX: 1, y: -1)
                self.replyMark.alpha = 0
            }
            if reply, case .message(let model)? = rows[swiped.id]?.kind { actions.reply(model.message) }
            self.swiped = nil
            swipeArmed = false
        default:
            break
        }
    }

    /// A new message's entrance, the desktop's `.msg[data-fresh]` (chat-messages.css): it rises
    /// into place from 10 points below on the arriving spring, its opacity up in the first few
    /// points (Design/Motion.swift); with Reduce Motion it's there in a frame.
    private func rise(_ ids: [String]) {
        collectionView.layoutIfNeeded()
        let cells = ids.compactMap { dataSource.indexPath(for: $0).flatMap(collectionView.cellForItem(at:)) }
        guard !cells.isEmpty else { return }
        // Upside down, a smaller y is lower on the screen.
        let travel = Motion.travel(Motion.Travel.message)
        for cell in cells {
            cell.alpha = 0
            cell.transform = CGAffineTransform(translationX: 0, y: -travel)
        }
        UIView.animate(Motion.enter) {
            for cell in cells { cell.transform = .identity }
        }
        UIView.animate(Motion.fadeIn) {
            for cell in cells { cell.alpha = 1 }
        }
    }

    #if DEBUG
    private var scrolledForScreenshot = false

    /// `-FluxScrollUp <points>`: once the history is in, read that far up, for screenshots;
    /// `-FluxScrollTo <words>`: bring the message saying them to the top.
    private func scrollForScreenshot() {
        let points = UserDefaults.standard.double(forKey: "FluxScrollUp")
        let words = UserDefaults.standard.string(forKey: "FluxScrollTo")
        guard points > 0 || words != nil, !scrolledForScreenshot, order.count > 3 else { return }
        scrolledForScreenshot = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            guard let self else { return }
            if let words, let id = self.order.first(where: { id in
                if case .message(let model)? = self.rows[id]?.kind { return model.message.content.contains(words) }
                return false
            }), let path = self.dataSource.indexPath(for: id) {
                // Upside down, the list's bottom is the screen's top.
                self.collectionView.scrollToItem(at: path, at: .bottom, animated: false)
            } else {
                self.collectionView.setContentOffset(CGPoint(x: 0, y: points), animated: false)
            }
        }
    }
    #endif

    func collectionView(_ collectionView: UICollectionView, willDisplay cell: UICollectionViewCell, forItemAt indexPath: IndexPath) {
        // Upside down, the last rows are the oldest: near them, the page before is asked for.
        if indexPath.item >= order.count - 4 { actions.reachedOldest() }
    }
}

// MARK: - Rows

struct ChatRowView: View {
    let row: ChatRow
    let actions: MessageListActions

    var body: some View {
        switch row.kind {
        case .start(let name):
            ChannelStart(name: name)
        case .loadingOlder:
            DelayedSpinner()
                .frame(maxWidth: .infinity, minHeight: 48)
        case .olderFailed:
            HStack(spacing: 12) {
                Text("Couldn't load messages.")
                    .type(.sm)
                    .foregroundStyle(Theme.textSecondary)
                Button("Retry") { actions.reachedOldest() }
                    .buttonStyle(FluxButtonStyle(variant: .secondary, height: 28, fullWidth: false))
            }
            .frame(maxWidth: .infinity, minHeight: 48)
        case .day(let label):
            DayDivider(label: label)
        case .unread:
            DayDivider(label: "New", unread: true)
        case .message(let model):
            MessageRowView(model: model, actions: actions)
        case .starter(let model?):
            MessageRowView(model: model, actions: MessageListActions(view: actions.view, openFile: actions.openFile,
                                                                     openPerson: actions.openPerson, confirmLink: actions.confirmLink))
                .padding(.bottom, 8)
        case .conversationStart(let model):
            ConversationStart(model: model)
        case .starter(nil):
            Text("The message this thread started from was deleted.")
                .type(.sm)
                .foregroundStyle(Theme.textMuted)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, Metrics.edge)
                .padding(.top, 16)
                .padding(.bottom, 8)
        }
    }
}

/// "Welcome to general", on a graphite tile with the channel's icon: said once, where the
/// channel begins.
struct ChannelStart: View {
    let name: String

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            RoundedRectangle(cornerRadius: Theme.radius)
                .fill(Theme.bgTertiary)
                .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border))
                .overlay(IconView(icon: .channelStart, size: 20).foregroundStyle(Theme.textMuted))
                .frame(width: 64, height: 64)
                .padding(.bottom, 8)
            Text(verbatim: "Welcome to \(name)")
                .type(.xl3, .semibold)
                .foregroundStyle(Theme.textPrimary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 40)
        .padding(.horizontal, Metrics.edge)
        .padding(.bottom, 16)
    }
}

/// A hairline across the list with the day ("Today", "Monday, November 30"), or where the
/// messages you haven't read begin: "New", in the primary text on a brighter line, at the line's
/// right end like a tab on it, as the desktop's `.msg-divider-unread` (ListMarkers.tsx).
struct DayDivider: View {
    let label: String
    var unread = false

    var body: some View {
        HStack(spacing: 8) {
            line
            Text(label)
                .type(.xs, unread ? .semibold : .medium)
                .monospacedDigit()
                .foregroundStyle(unread ? Theme.textPrimary : Theme.textMuted)
                .fixedSize()
            // The day sits in the middle; "New" has only a stub of line after it.
            if unread { line.frame(width: 8) } else { line }
        }
        .padding(.horizontal, Metrics.edge)
        // chat-messages.css: a day's divider has --space-6 above it, the New one --space-4.
        .padding(.top, unread ? 16 : 24)
        .padding(.bottom, 8)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(unread ? "New messages" : label)
        .accessibilityIdentifier(unread ? "unread-divider" : "day-divider")
    }

    /// The hairline: the border color, brighter (the primary text at 32%) for "New".
    private var line: some View {
        Rectangle().fill(unread ? Theme.textPrimary.opacity(0.32) : Theme.border).frame(height: 1)
    }
}

/// A message: the first of a group shows the avatar, name and time (and, for a reply, the quote
/// above them); the rest only their text. No card per message. A message that mentions you has
/// the mention bar and tint. A long press offers reactions, replying, editing and the text; a
/// swipe to the left replies.
struct MessageRowView: View {
    let model: MessageRowModel
    let actions: MessageListActions
    /// The spoilers shown here, by number; each opens on its own tap.
    @State private var revealed: Set<Int> = []

    private var context: BodyContext {
        BodyContext(me: model.body.me, emoji: model.body.emoji, markup: model.body.markup, revealed: revealed)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            if let reply = model.parsed.reply, model.head {
                Button { actions.openReply(model.message) } label: {
                    ReplyLine(reply: reply, name: model.replyAuthorName ?? reply.author, avatar: model.replyAvatar)
                }
                .buttonStyle(.plain)
                .disabled(!model.interactive)
                .accessibilityHint("Shows the message it answers")
            }
            HStack(alignment: .top, spacing: Metrics.avatarGap) {
                Group {
                    if model.head {
                        // Its top on the name's cap height, as Discord sets it.
                        Avatar(name: model.author, url: model.avatar, size: Metrics.messageAvatar)
                            .contentShape(Circle())
                            .tapOrHold(tap: { actions.openPerson(model.message.senderId) },
                                       hold: { if model.interactive { actions.openActions(model.message) } })
                            .padding(.top, 3)
                            .accessibilityElement(children: .ignore)
                            .accessibilityAddTraits(.isButton)
                            .accessibilityLabel("\(model.author)'s profile")
                            .accessibilityAction { actions.openPerson(model.message.senderId) }
                    } else {
                        Color.clear.frame(height: 1)
                    }
                }
                .frame(width: Metrics.messageAvatar)

                VStack(alignment: .leading, spacing: 0) {
                    if model.head {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(model.author)
                                .type(.lg, .semibold)
                                .foregroundStyle(Theme.textPrimary)
                                .lineLimit(1)
                                .tapOrHold(tap: { actions.openPerson(model.message.senderId) },
                                           hold: { if model.interactive { actions.openActions(model.message) } })
                            Text(model.time)
                                .type(.xs)
                                .monospacedDigit()
                                .foregroundStyle(Theme.textMuted)
                        }
                    }
                    if let forward = model.message.forward {
                        // A forward shows its snapshot in place of the message's own parts.
                        ForwardView(forward: forward, blocks: model.parsed.forwardBlocks, files: model.forwardFiles,
                                    source: model.forwardSource, context: context, media: model.media, actions: actions)
                    } else if model.parsed.sticker != nil {
                        StickerView(art: model.sticker)
                    } else if !model.parsed.blocks.isEmpty, !model.embedStandsIn, model.message.poll == nil {
                        // A poll's text is its question, which its card says.
                        MessageBlocks(
                            blocks: model.parsed.blocks,
                            context: context,
                            edited: model.message.editedAt != nil,
                            emojiOnly: model.parsed.emojiOnly
                        )
                        // A hold on the text is the message's, links and spoilers in it included
                        // (their taps reach a little past them, and went first): the menu, with
                        // its Open link and Copy link. A tap still opens a link.
                        .highPriorityGesture(LongPressGesture(minimumDuration: 0.35).onEnded { _ in
                            guard model.interactive else { return }
                            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                            actions.openActions(model.message)
                        })
                    }
                    if model.message.forward == nil, let poll = model.message.poll {
                        PollView(poll: poll, me: model.me, canEnd: model.canEndPoll, voterNames: model.voterNames,
                                 vote: { actions.vote($0, model.message) },
                                 end: { actions.endPoll(model.message) },
                                 refresh: { actions.refreshPoll(model.message) })
                    }
                    if model.message.forward == nil, !model.files.isEmpty {
                        MessageAttachments(files: model.files, media: model.media, actions: actions)
                            .padding(.top, 4)
                    }
                    if model.message.forward == nil, model.showsEmbeds {
                        MessageEmbeds(embeds: model.embeds, links: model.parsed.links, media: model.media, actions: actions)
                    }
                    if let pinnedBy = model.pinnedBy {
                        PinMark(by: pinnedBy)
                            .transition(.row)
                    }
                    if !model.reactions.isEmpty {
                        // The first reaction pops in with its chip; the rest pop in beside it.
                        ReactionChips(messageId: model.message.id, groups: model.reactions, me: model.me,
                                      toggle: { emoji in actions.toggleReaction(emoji, model.message) },
                                      reactors: { emoji in actions.showReactors(model.message, emoji) })
                            .padding(.top, 4)
                            .transition(.popping(from: .leading))
                    }
                    if let thread = model.thread {
                        ThreadCard(thread: thread) { actions.openThread(thread.id) }
                            .padding(.top, 4)
                            .transition(.row)
                    } else if model.nudge {
                        ThreadNudge { actions.continueInThread(model.message) }
                            .padding(.top, 4)
                            .transition(.row)
                    }
                }
                // To the row's right margin: a Spacer here would take the stack's spacing too.
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.horizontal, Metrics.edge)
        .padding(.top, model.head ? (model.afterDivider ? 4 : Metrics.groupTop) : Metrics.followTop)
        .padding(.bottom, 2)
        .background {
            if model.flashed {
                Theme.accentSoft
            } else if model.mentionsMe {
                (model.highlighted ? Theme.mention.opacity(0.14) : Theme.mentionSoft)
                    .overlay(alignment: .leading) { Theme.mention.frame(width: 2) }
            } else if model.highlighted {
                Theme.messageActive
            } else if model.message.senderId == model.me, model.interactive {
                // Your own messages, barely there, as the desktop marks them by default.
                Theme.ownMessage
            }
        }
        .animation(.easeOut(duration: 0.4), value: model.flashed)
        .background(alignment: .topLeading) {
            if model.thread != nil {
                ThreadSpine(head: model.head, reply: model.head && model.parsed.reply != nil,
                            top: model.head ? (model.afterDivider ? 4 : Metrics.groupTop) : Metrics.followTop)
            }
        }
        .contentShape(Rectangle())
        // A hidden spoiler is a link to itself: a tap shows it; a masked link asks first; other
        // links open as usual.
        .messageLinks(reveal: { revealed.insert($0) }, confirm: actions.confirmLink)
        .onLongPressGesture(minimumDuration: 0.35) {
            guard model.interactive else { return }
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            actions.openActions(model.message)
        }
        .accessibilityAction(named: "Message actions") { if model.interactive { actions.openActions(model.message) } }
        .accessibilityAction(named: model.thread == nil ? "Reply" : "Open thread") {
            guard model.interactive else { return }
            if let thread = model.thread { actions.openThread(thread.id) } else { actions.reply(model.message) }
        }
    }
}

/// A pinned message's mark after its parts: a small muted pin and who pinned it, which the
/// desktop's says on hover (pins/PinMark.tsx).
struct PinMark: View {
    let by: String

    var body: some View {
        HStack(spacing: 4) {
            IconView(icon: .pin, size: 12)
            Text("Pinned by \(by)").type(.xs)
        }
        .foregroundStyle(Theme.textMuted)
        .padding(.top, 2)
        .accessibilityElement(children: .combine)
    }
}

/// Under a message collecting replies in the channel (threads/nudge.ts): the one quiet way to take
/// that conversation to a thread, where its card will hang once it starts.
struct ThreadNudge: View {
    let start: () -> Void

    var body: some View {
        Button(action: start) {
            HStack(spacing: 6) {
                IconView(icon: .thread, size: 14)
                Text("Continue in a thread").type(.compact)
            }
            .foregroundStyle(Theme.textMuted)
            .padding(.horizontal, 10)
            .frame(minHeight: 30)
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("continue-in-thread")
    }
}

/// The card under a message that started a thread: the thread mark, its name when someone gave
/// one, the last three who wrote in it, how many messages and when the last came. No color at
/// rest; something new in it for you takes the accent.
struct ThreadCard: View {
    let thread: ThreadCardModel
    let open: () -> Void
    @Scaled(30) private var height

    var body: some View {
        Button(action: open) {
            // As wide as it needs: the time goes before the name is cut.
            ViewThatFits(in: .horizontal) {
                line(time: true, faces: true).fixedSize()
                line(time: false, faces: true).fixedSize()
                line(time: false, faces: false).fixedSize()
                line(time: false, faces: false)
            }
            .padding(.leading, 8)
            .padding(.trailing, 12)
            .frame(height: height)
            .contentShape(Rectangle())
        }
        .buttonStyle(ThreadCardStyle())
        .accessibilityLabel("Thread \(thread.fullName), \(thread.countLabel.lowercased())\(thread.unread ? ", unread" : "")\(thread.archived ? ", archived" : "")")
        .accessibilityIdentifier("thread-card-\(thread.fullName)")
    }

    private func line(time: Bool, faces showFaces: Bool) -> some View {
            HStack(spacing: 6) {
                IconView(icon: .thread, size: 14).foregroundStyle(Theme.textMuted)
                if let name = thread.name {
                    Text(name)
                        .type(.sm, thread.unread ? .semibold : .medium)
                        .foregroundStyle(Theme.textPrimary)
                        .lineLimit(1)
                        .layoutPriority(-1)
                }
                if showFaces, !thread.faces.isEmpty {
                    HStack(spacing: -5) {
                        ForEach(thread.faces.indices, id: \.self) { index in
                            Avatar(name: thread.faces[index].name, url: thread.faces[index].image, size: 16)
                                .overlay(Circle().strokeBorder(Theme.bgPrimary, lineWidth: 1.5).padding(-1.5))
                                .zIndex(Double(thread.faces.count - index))
                        }
                    }
                }
                Text(thread.countLabel)
                    .type(.sm, thread.unread ? .medium : .regular)
                    .monospacedDigit()
                    .foregroundStyle(thread.unread ? Theme.accent : Theme.textSecondary)
                    .fixedSize()
                if time, let when = thread.when {
                    Text(when).type(.sm).monospacedDigit().foregroundStyle(Theme.textMuted).fixedSize()
                }
                if thread.archived {
                    Text("Archived").type(.sm).foregroundStyle(Theme.textMuted).fixedSize()
                }
            }
    }

    private struct ThreadCardStyle: ButtonStyle {
        func makeBody(configuration: Configuration) -> some View {
            configuration.label
                .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(configuration.isPressed ? Theme.modifierHover : .clear))
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium)
                    .strokeBorder(configuration.isPressed ? Theme.textPrimary.opacity(0.16) : Theme.border))
        }
    }
}

/// The reply quote's spine turned down: from under the author's face (or the first line of a
/// follow-up) down the gutter and into the middle of the thread's card, the row's last part.
struct ThreadSpine: View {
    let head: Bool
    let reply: Bool
    /// The row's top padding.
    let top: CGFloat
    @Scaled(30) private var card

    var body: some View {
        GeometryReader { box in
            Path { path in
                let x = Metrics.edge + Metrics.messageAvatar / 2
                // The reply line is 18 tall with 2 under it, then the face (3 down); a follow-up
                // starts under its first line.
                let start = top + (head ? (reply ? 20 : 0) + 3 + Metrics.messageAvatar + 4 : TypeStep.lg.leading + 4)
                let end = box.size.height - 2 - card / 2
                guard end > start + 6 else { return }
                path.move(to: CGPoint(x: x, y: start))
                path.addLine(to: CGPoint(x: x, y: end - 6))
                path.addQuadCurve(to: CGPoint(x: x + 6, y: end), control: CGPoint(x: x, y: end))
                path.addLine(to: CGPoint(x: Metrics.textColumn - 4, y: end))
            }
            .stroke(Theme.spine, style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
        }
        .accessibilityHidden(true)
    }
}

/// A reply's quote, above its header: the quoted person's picture and name, and the first line
/// of what they said, joined to the avatar by a spine. A tap shows the message it answers.
struct ReplyLine: View {
    let reply: ReplyQuote
    /// As the community shows them (their nickname here).
    var name: String?
    let avatar: String?

    var body: some View {
        let shown = name ?? reply.author
        HStack(spacing: 6) {
            // To the text column, where the quote's face sits (as the desktop's `msg-reply`).
            ReplySpine()
                .stroke(Theme.spine, style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
                .frame(width: Metrics.textColumn - Metrics.edge - 10, height: 18)
                .padding(.trailing, 4)
            Avatar(name: shown, url: avatar, size: 16)
            Text(shown)
                .type(.sm, .semibold)
                .foregroundStyle(Theme.textPrimary)
                .lineLimit(1)
                .fixedSize()
            Text(reply.text)
                .type(.sm)
                .foregroundStyle(Theme.textSecondary)
                .lineLimit(1)
        }
        .contentShape(Rectangle())
        // One element, with nothing of the quote's text standing apart from the message's own.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Replying to \(shown): \(reply.text)")
    }
}

/// From the middle of the avatar column up and round to the quote.
struct ReplySpine: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        let radius: CGFloat = 6
        // From the middle of the avatar column.
        let x = rect.minX + Metrics.messageAvatar / 2
        path.move(to: CGPoint(x: x, y: rect.maxY))
        path.addLine(to: CGPoint(x: x, y: rect.midY + radius))
        path.addQuadCurve(to: CGPoint(x: x + radius, y: rect.midY), control: CGPoint(x: x, y: rect.midY))
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
        return path
    }
}

/// A tap does one thing and a press held does another: one gesture for both, the hold first.
/// Side by side, SwiftUI gives a part's tap the touch until the tap gives up, well past the
/// hold's 0.35 s; and a small part's tap reaches a little past its edges, so a tap on a name took
/// a press on the line of text under it from the message's own hold.
struct TapOrHold: ViewModifier {
    let tap: () -> Void
    let hold: () -> Void

    // `Self.Content`: FluxChat has a Content of its own.
    func body(content: Self.Content) -> some View {
        content.gesture(
            LongPressGesture(minimumDuration: 0.35)
                .onEnded { _ in
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    hold()
                }
                .exclusively(before: TapGesture().onEnded { tap() })
        )
    }
}

extension View {
    func tapOrHold(tap: @escaping () -> Void, hold: @escaping () -> Void) -> some View {
        modifier(TapOrHold(tap: tap, hold: hold))
    }
}

/// Reaction chips under a message: tabular counts, an accent edge on the ones you added. A tap
/// adds yours or takes it back; a long press says who reacted.
struct ReactionChips: View {
    let messageId: String
    let groups: [ReactionGroup]
    let me: String
    let toggle: (String) -> Void
    var reactors: (String) -> Void = { _ in }

    var body: some View {
        FlowLayout(spacing: 4) {
            // Made by Chip's own init, not a closure of this body: SwiftUI may make a list's items
            // on its render thread while something animates (ChannelList.swift).
            ForEach(groups.map { Chip.Item(group: $0, mine: $0.userIds.contains(me), messageId: messageId,
                                           toggle: { toggle($0) }, reactors: { reactors($0) }) },
                    content: Chip.init)
        }
        // A new reaction pops in and the chips after it slide over for it; one taken back to
        // nothing shrinks away as they close up.
        .animation(Motion.move, value: groups.map(\.emoji))
    }

    /// One reaction: its emoji and count, the accent while yours is in it.
    private struct Chip: View {
        struct Item: Identifiable {
            let group: ReactionGroup
            let mine: Bool
            let messageId: String
            let toggle: @MainActor (String) -> Void
            let reactors: @MainActor (String) -> Void
            var id: String { group.emoji }
        }

        let item: Item

        nonisolated init(_ item: Item) {
            self.item = item
        }

        var body: some View {
            let group = item.group
            let mine = item.mine
            HStack(spacing: 6) {
                Text(verbatim: group.emoji).font(.system(size: 15))
                // The count rolls up and down as people react and take theirs back.
                Text("\(group.count)")
                    .type(.sm, .medium)
                    .monospacedDigit()
                    .rolling(group.count)
            }
            .foregroundStyle(mine ? Theme.accent : Theme.textSecondary)
            .padding(.leading, 6)
            .padding(.trailing, 8)
            .frame(minHeight: 26)
            .background(RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(mine ? Theme.accentSoft : Theme.bgSecondary))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(mine ? Theme.accentLine : Theme.border))
            .animation(Motion.enterSmall, value: mine)
            .contentShape(Rectangle())
            .tapOrHold(tap: {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                item.toggle(group.emoji)
            }, hold: { item.reactors(group.emoji) })
            .accessibilityElement(children: .ignore)
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel("\(group.emoji), \(group.count) \(group.count == 1 ? "reaction" : "reactions")\(mine ? ", including yours" : "")")
            .accessibilityAction { item.toggle(group.emoji) }
            .accessibilityAction(named: "Who reacted") { item.reactors(group.emoji) }
            .accessibilityIdentifier("reaction-\(item.messageId)-\(group.emoji)")
            .transition(.pop)
        }
    }
}

/// Lays its pieces in rows, wrapping at the width it is given.
struct FlowLayout: Layout {
    var spacing: CGFloat = 4

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arrange(subviews, width: proposal.width ?? .infinity).size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let arranged = arrange(subviews, width: bounds.width)
        for (subview, origin) in zip(subviews, arranged.origins) {
            subview.place(at: CGPoint(x: bounds.minX + origin.x, y: bounds.minY + origin.y), proposal: .unspecified)
        }
    }

    private func arrange(_ subviews: Subviews, width: CGFloat) -> (size: CGSize, origins: [CGPoint]) {
        var origins: [CGPoint] = []
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var widest: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0, x + size.width > width {
                y += rowHeight + spacing
                x = 0
                rowHeight = 0
            }
            origins.append(CGPoint(x: x, y: y))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
            widest = max(widest, x - spacing)
        }
        return (CGSize(width: widest, height: y + rowHeight), origins)
    }
}

/// Over the bottom of the list while reading back through history: how many new messages came
/// in, and a way back to the newest (ListMarkers.tsx JumpToPresent).
struct JumpToPresent: View {
    let newCount: Int
    let since: String?
    let jump: () -> Void

    var body: some View {
        Button(action: jump) {
            HStack(spacing: 8) {
                Group {
                    if newCount > 0 {
                        Text("\(newCount) new \(newCount == 1 ? "message" : "messages")\(since.map { " since \($0)" } ?? "")")
                    } else {
                        Text("You're viewing older messages")
                    }
                }
                .type(.sm)
                .monospacedDigit()
                .foregroundStyle(Theme.textSecondary)
                .lineLimit(1)
                Spacer(minLength: 8)
                // The desktop's ghost button: secondary text, medium.
                HStack(spacing: 4) {
                    Text("Jump to present").type(.sm, .medium)
                    IconView(icon: .arrowDown, size: 14)
                }
                .foregroundStyle(Theme.textSecondary)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 40)
            .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgTertiary))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(Theme.border))
            .contentShape(RoundedRectangle(cornerRadius: Theme.radiusMedium))
        }
        .buttonStyle(.plain)
        .padding(.horizontal, Metrics.edge)
        .accessibilityIdentifier("jump-to-present")
    }
}
