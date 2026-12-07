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
        case message(MessageRowModel)
    }

    let id: String
    let kind: Kind
}

/// A message as its text reads: worked out once per message and kept, not on every redraw.
struct ParsedMessage: Equatable {
    let reply: ReplyQuote?
    let blocks: [Markup.Block]
    let emojiOnly: Bool
    let mentionsMe: Bool
    let hasSpoilers: Bool
}

struct MessageRowModel: Equatable {
    let message: Message
    /// First of its group: the avatar, name and time.
    let head: Bool
    /// Right under a day divider, which already spaces it.
    let afterDivider: Bool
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
}

/// The message list. A collection view drawn upside down, the way chat lists are built: it
/// starts at the newest message without measuring everything above it, rows above can change
/// height without moving what is on screen, and older pages land above it.
struct MessageList: UIViewControllerRepresentable {
    let rows: [ChatRow]
    let actions: MessageListActions

    func makeUIViewController(context: Context) -> MessageListController {
        MessageListController()
    }

    func updateUIViewController(_ controller: MessageListController, context: Context) {
        controller.actions = actions
        controller.show(rows)
    }
}

final class MessageListController: UIViewController, UICollectionViewDelegate {
    var actions = MessageListActions()
    private var rows: [String: ChatRow] = [:]
    private var order: [String] = []
    private var collectionView: UICollectionView!
    private var dataSource: UICollectionViewDiffableDataSource<Int, String>!

    override func viewDidLoad() {
        super.viewDidLoad()
        var list = UICollectionLayoutListConfiguration(appearance: .plain)
        list.showsSeparators = false
        list.backgroundColor = .clear
        collectionView = UICollectionView(frame: view.bounds, collectionViewLayout: UICollectionViewCompositionalLayout.list(using: list))
        collectionView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        collectionView.backgroundColor = .clear
        collectionView.transform = CGAffineTransform(scaleX: 1, y: -1)
        collectionView.allowsSelection = false
        collectionView.showsVerticalScrollIndicator = false
        collectionView.keyboardDismissMode = .onDrag
        collectionView.delegate = self
        view.addSubview(collectionView)

        let registration = UICollectionView.CellRegistration<UICollectionViewCell, String> { [weak self] cell, _, id in
            guard let self, let row = self.rows[id] else { return }
            let actions = self.actions
            cell.contentConfiguration = UIHostingConfiguration { ChatRowView(row: row, actions: actions) }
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

        var snapshot = NSDiffableDataSourceSnapshot<Int, String>()
        snapshot.appendSections([0])
        snapshot.appendItems(ids)
        snapshot.reconfigureItems(ids.filter { previous[$0] != nil && previous[$0] != rows[$0] })

        // Upside down, the bottom of the list is offset zero.
        let atBottom = collectionView.contentOffset.y <= 2
        let newerArrived = !order.isEmpty && order.first != ids.first
        let heightBefore = collectionView.contentSize.height
        let offsetBefore = collectionView.contentOffset.y
        dataSource.apply(snapshot, animatingDifferences: !previous.isEmpty && atBottom)
        if newerArrived && !atBottom {
            // Something arrived below while you read above: what you read stays where it was.
            collectionView.layoutIfNeeded()
            collectionView.contentOffset.y = offsetBefore + (collectionView.contentSize.height - heightBefore)
        }
        order = ids
    }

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
        case .message(let model):
            MessageRowView(model: model, actions: actions)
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
        .padding(.horizontal, 16)
        .padding(.bottom, 16)
    }
}

struct DayDivider: View {
    let label: String

    var body: some View {
        HStack(spacing: 8) {
            Rectangle().fill(Theme.border).frame(height: 1)
            Text(label)
                .type(.xs, .medium)
                .monospacedDigit()
                .foregroundStyle(Theme.textMuted)
                .fixedSize()
            Rectangle().fill(Theme.border).frame(height: 1)
        }
        .padding(.horizontal, 16)
        .padding(.top, 24)
        .padding(.bottom, 8)
        .accessibilityElement(children: .combine)
    }
}

/// A message: the first of a group shows the avatar, name and time (and, for a reply, the quote
/// above them); the rest only their text. No card per message. A message that mentions you has
/// the mention bar and tint. A long press offers reactions, replying, editing and the text.
struct MessageRowView: View {
    let model: MessageRowModel
    let actions: MessageListActions
    @State private var spoilersShown = false

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            if let reply = model.parsed.reply, model.head {
                ReplyLine(reply: reply, avatar: model.replyAvatar)
            }
            HStack(alignment: .top, spacing: 16) {
                Group {
                    if model.head {
                        Avatar(name: model.author, url: model.avatar, size: 40)
                            .padding(.top, 2)
                    } else {
                        Color.clear.frame(height: 1)
                    }
                }
                .frame(width: 40)

                VStack(alignment: .leading, spacing: 0) {
                    if model.head {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(model.author)
                                .type(.lg, .semibold)
                                .foregroundStyle(Theme.textPrimary)
                                .lineLimit(1)
                            Text(model.time)
                                .type(.xs)
                                .monospacedDigit()
                                .foregroundStyle(Theme.textMuted)
                        }
                    }
                    if !model.parsed.blocks.isEmpty {
                        MessageBlocks(
                            blocks: model.parsed.blocks,
                            context: BodyContext(me: model.body.me, emoji: model.body.emoji, spoilersShown: spoilersShown),
                            edited: model.message.editedAt != nil,
                            emojiOnly: model.parsed.emojiOnly
                        )
                        .modifier(RevealOnTap(active: model.parsed.hasSpoilers && !spoilersShown) { spoilersShown = true })
                    }
                    ForEach(model.files) { file in
                        AttachmentView(file: file)
                            .padding(.top, 4)
                    }
                    if !model.reactions.isEmpty {
                        ReactionChips(messageId: model.message.id, groups: model.reactions, me: model.me) { emoji in
                            actions.toggleReaction(emoji, model.message)
                        }
                        .padding(.top, 4)
                    }
                }
                Spacer(minLength: 0)
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, model.head ? (model.afterDivider ? 4 : 20) : 2)
        .padding(.bottom, 2)
        .background {
            if model.parsed.mentionsMe {
                Theme.mentionSoft.overlay(alignment: .leading) { Theme.mention.frame(width: 2) }
            }
        }
        .contentShape(Rectangle())
        .onLongPressGesture(minimumDuration: 0.35) { actions.openActions(model.message) }
        .accessibilityAction(named: "Message actions") { actions.openActions(model.message) }
    }
}

/// While a message hides spoilers, a tap on its text shows them; after that its links work as usual.
struct RevealOnTap: ViewModifier {
    let active: Bool
    let reveal: () -> Void

    func body(content: Content) -> some View {
        if active {
            content
                .contentShape(Rectangle())
                .onTapGesture(perform: reveal)
                .accessibilityAction(named: "Show spoilers", reveal)
        } else {
            content
        }
    }
}

/// A reply's quote, above its header: the quoted person's picture and name, and the first line
/// of what they said, joined to the avatar by a spine.
struct ReplyLine: View {
    let reply: ReplyQuote
    let avatar: String?

    var body: some View {
        HStack(spacing: 6) {
            ReplySpine()
                .stroke(Theme.textPrimary.opacity(0.18), style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
                .frame(width: 40, height: 18)
                .padding(.trailing, 4)
            Avatar(name: reply.author, url: avatar, size: 16)
            Text(reply.ping ? "@\(reply.author)" : reply.author)
                .type(.sm, .semibold)
                .foregroundStyle(Theme.textPrimary)
                .lineLimit(1)
                .fixedSize()
            Text(reply.text)
                .type(.sm)
                .foregroundStyle(Theme.textSecondary)
                .lineLimit(1)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Replying to \(reply.author): \(reply.text)")
    }
}

/// From the middle of the avatar column up and round to the quote.
struct ReplySpine: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        let radius: CGFloat = 6
        path.move(to: CGPoint(x: rect.midX, y: rect.maxY))
        path.addLine(to: CGPoint(x: rect.midX, y: rect.midY + radius))
        path.addQuadCurve(to: CGPoint(x: rect.midX + radius, y: rect.midY), control: CGPoint(x: rect.midX, y: rect.midY))
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
        return path
    }
}

/// A photo at its own shape, up to 280 by 320; any other file as its name, which opens it.
struct AttachmentView: View {
    let file: AttachmentFile

    var body: some View {
        let attachment = file.attachment
        if attachment.isImage {
            let size = Self.fit(width: attachment.width, height: attachment.height)
            RemoteImage(url: file.url) { Theme.bgTertiary }
                .frame(width: size.width, height: size.height)
                .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSmall))
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border))
                .accessibilityLabel(attachment.filename)
        } else {
            Link(destination: file.url) {
                HStack(spacing: 8) {
                    Text(attachment.filename)
                        .type(.md, .medium)
                        .foregroundStyle(Theme.accent)
                        .lineLimit(1)
                    Text(ByteCountFormatter.string(fromByteCount: Int64(attachment.size), countStyle: .file))
                        .type(.xs)
                        .foregroundStyle(Theme.textMuted)
                }
            }
        }
    }

    static func fit(width: Int?, height: Int?) -> CGSize {
        guard let width, let height, width > 0, height > 0 else { return CGSize(width: 280, height: 200) }
        let scale = min(1, 280 / CGFloat(width), 320 / CGFloat(height))
        return CGSize(width: max(1, CGFloat(width) * scale), height: max(1, CGFloat(height) * scale))
    }
}

/// Reaction chips under a message: tabular counts, an accent edge on the ones you added.
struct ReactionChips: View {
    let messageId: String
    let groups: [ReactionGroup]
    let me: String
    let toggle: (String) -> Void

    var body: some View {
        FlowLayout(spacing: 4) {
            ForEach(groups) { group in
                let mine = group.userIds.contains(me)
                Button { toggle(group.emoji) } label: {
                    HStack(spacing: 6) {
                        Text(verbatim: group.emoji).font(.system(size: 16))
                        Text("\(group.count)")
                            .type(.sm, .medium)
                            .monospacedDigit()
                    }
                    .foregroundStyle(mine ? Theme.accent : Theme.textSecondary)
                    .padding(.leading, 6)
                    .padding(.trailing, 8)
                    .frame(height: 30)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(mine ? Theme.accentSoft : Theme.bgSecondary))
                    .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(mine ? Theme.accentLine : Theme.border))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(group.emoji), \(group.count) \(group.count == 1 ? "reaction" : "reactions")\(mine ? ", including yours" : "")")
                .accessibilityIdentifier("reaction-\(messageId)-\(group.emoji)")
            }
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
