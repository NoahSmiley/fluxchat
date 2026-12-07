import FluxChat
import FluxProtocol
import SwiftUI
import UIKit

/// A channel: its history above the composer, newest at the bottom.
struct ChatScreen: View {
    let channelId: String
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @State private var draft = ""
    @State private var mode = ComposerMode.writing
    /// What was being written before an edit took the field.
    @State private var savedDraft = ""
    @State private var acting: Message?
    @State private var deleting: Message?
    @State private var deleteAfterSheet: Message?
    @State private var cache = ParseCache()
    @State private var emojiImages: [String: UIImage] = [:]

    var body: some View {
        let name = chat.channel(channelId)?.name ?? ""
        let history = chat.histories[channelId]
        VStack(spacing: 0) {
            ZStack {
                MessageList(rows: rows(history, channelName: name), actions: actions)
                if history?.messages.isEmpty ?? true {
                    switch history?.firstPage {
                    case .failed(let message)?:
                        VStack(spacing: 12) {
                            Text(message)
                                .type(.md)
                                .foregroundStyle(Theme.textSecondary)
                            Button("Retry") { Task { await chat.loadNewest(channelId) } }
                                .buttonStyle(FluxButtonStyle(variant: .secondary, height: 28, fullWidth: false))
                        }
                    case .loading?, nil:
                        DelayedSpinner()
                    case .loaded?:
                        EmptyView()
                    }
                }
            }
            Composer(
                placeholder: "Message \(name)",
                text: $draft,
                mode: $mode,
                status: status,
                author: { [chat] in chat.name(of: $0.senderId) },
                send: send
            )
        }
        .background(Theme.bgPrimary)
        .navigationTitle(name)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: channelId) { await chat.open(channelId) }
        .task(id: chat.customEmojis.count) { await loadEmojiImages() }
        .onDisappear {
            chat.stopTyping(in: channelId)
            chat.close(channelId)
        }
        .onChange(of: draft) { _, text in
            guard !mode.isEditing else { return }
            if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                chat.stopTyping(in: channelId)
            } else {
                chat.noteTyping(in: channelId)
            }
        }
        .sheet(item: $acting, onDismiss: {
            // Asked only once the sheet has gone: an alert raised while it is still leaving has
            // nothing to present from, and its buttons do nothing.
            if let message = deleteAfterSheet {
                deleteAfterSheet = nil
                deleting = message
            }
        }) { message in
            MessageActions(
                message: message,
                mine: message.senderId == chat.me.id,
                quick: quickReactions,
                chosen: Set(chat.reactions(of: message).filter { $0.userIds.contains(chat.me.id) }.map(\.emoji)),
                react: { chat.toggleReaction($0, on: message) },
                reply: { mode = .replying(message, ping: true) },
                edit: {
                    savedDraft = draft
                    draft = Replies.parse(message.content, memberNames: chat.memberNames).body
                    mode = .editing(message)
                },
                delete: { deleteAfterSheet = message }
            )
        }
        // The message travels with the alert: closing it clears `deleting` before a button's action
        // could read it.
        .alert("Delete message", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
               presenting: deleting) { message in
            Button("Cancel", role: .cancel) {}
            Button("Delete", role: .destructive) { chat.delete(message) }
        } message: { _ in
            Text("It will be removed for everyone. This can't be undone.")
        }
    }

    /// The line above the field: "Reconnecting…" while the socket is down, the server's last
    /// refusal, or who is typing.
    private var status: ComposerStatus {
        if !chat.isConnected { return .reconnecting }
        if let notice = chat.notice { return .notice(notice) }
        let names = (chat.typing[channelId] ?? []).map { chat.name(of: $0) }
        return names.isEmpty ? .none : .typing(names)
    }

    private func send() -> Bool {
        switch mode {
        case .writing:
            guard chat.send(draft, to: channelId) else { return false }
        case let .replying(original, ping):
            guard chat.reply(draft, to: original, ping: ping) else { return false }
            mode = .writing
        case .editing(let message):
            // Emptied, it changes nothing, as on the desktop.
            let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty {
                guard chat.edit(message, to: text) else { return false }
            }
            mode = .writing
            draft = savedDraft
            savedDraft = ""
            return false
        }
        chat.stopTyping(in: channelId)
        return true
    }

    private var actions: MessageListActions {
        MessageListActions(
            reachedOldest: { [chat, channelId] in Task { await chat.loadOlder(channelId) } },
            openActions: { acting = $0 },
            toggleReaction: { [chat] emoji, message in chat.toggleReaction(emoji, on: message) }
        )
    }

    /// The person's favorites first, then a few everyone reaches for.
    private var quickReactions: [String] {
        var seen = Set<String>()
        return (chat.favoriteEmoji + ["👍", "❤️", "😂", "😮", "😢", "🔥"])
            .filter { seen.insert($0).inserted }
            .prefix(6)
            .map { $0 }
    }

    /// The community's emoji pictures, for showing them in the line.
    private func loadEmojiImages() async {
        for emoji in chat.customEmojis where emojiImages[emoji.name] == nil {
            let url = session.api.baseURL.appending(path: "api/files/\(emoji.attachmentId)/\(emoji.filename)")
            if let image = await ImageStore.shared.load(url) { emojiImages[emoji.name] = image }
        }
    }

    /// The list's rows, newest first: it is drawn upside down, so it starts at the bottom and
    /// older pages land above without moving what is on screen.
    private func rows(_ history: ChannelHistory?, channelName: String) -> [ChatRow] {
        guard let history else { return [] }
        let context = chat.markupContext
        let me = chat.name(of: chat.me.id)
        let body = BodyContext(me: me, emoji: emojiImages)
        var rows: [ChatRow] = []
        rows.reserveCapacity(history.messages.count + 8)
        var afterDivider = false
        let items = Timeline.items(history.messages, forceHead: { cache.parsed($0, context, me: me).reply != nil })
        for item in items {
            switch item.kind {
            case .day(let label):
                rows.append(ChatRow(id: item.id, kind: .day(label)))
                afterDivider = true
            case let .message(message, head):
                let parsed = cache.parsed(message, context, me: me)
                let time = Timestamp.parse(message.createdAt).map { Timeline.clock($0) } ?? ""
                let replyAuthor = parsed.reply.flatMap { reply in chat.members.values.first { $0.username == reply.author } }
                rows.append(ChatRow(id: message.id, kind: .message(MessageRowModel(
                    message: message,
                    head: head,
                    afterDivider: afterDivider,
                    author: chat.name(of: message.senderId),
                    avatar: chat.image(of: message.senderId),
                    time: time,
                    reactions: history.reactions[message.id] ?? [],
                    me: chat.me.id,
                    files: message.attachments.map { AttachmentFile(attachment: $0, url: session.api.fileURL($0)) },
                    parsed: parsed,
                    replyAvatar: replyAuthor?.image,
                    body: body
                ))))
                afterDivider = false
            }
        }
        rows.reverse()
        if history.loadingOlder {
            rows.append(ChatRow(id: "older", kind: .loadingOlder))
        } else if history.olderFailed {
            rows.append(ChatRow(id: "older", kind: .olderFailed))
        } else if !history.hasMore, history.firstPage == .loaded {
            // Said once the server has said there is nothing older.
            rows.append(ChatRow(id: "start", kind: .start(channelName)))
        }
        return rows
    }
}

/// Each message's text worked out once: the list is rebuilt for every event, and a long history
/// would parse every message each time.
@MainActor
final class ParseCache {
    private var entries: [String: (content: String, key: Int, parsed: ParsedMessage)] = [:]

    func parsed(_ message: Message, _ context: Markup.Context, me: String) -> ParsedMessage {
        var hasher = Hasher()
        hasher.combine(context)
        hasher.combine(me)
        let key = hasher.finalize()
        if let entry = entries[message.id], entry.content == message.content, entry.key == key { return entry.parsed }
        let (reply, body) = Replies.parse(message.content, memberNames: context.memberNames)
        let blocks = body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? [] : Markup.blocks(body, context)
        let parsed = ParsedMessage(
            reply: reply,
            blocks: blocks,
            emojiOnly: EmojiText.isEmojiOnly(body, customEmoji: context.customEmoji),
            mentionsMe: Replies.mentionsMe(message.content, username: me, memberNames: context.memberNames),
            hasSpoilers: blocks.contains(where: Self.hasSpoiler)
        )
        entries[message.id] = (message.content, key, parsed)
        return parsed
    }

    private static func hasSpoiler(_ block: Markup.Block) -> Bool {
        switch block {
        case .paragraph(let inline), .heading(_, let inline), .subtext(let inline): inline.contains(where: hasSpoiler)
        case .quote(let blocks): blocks.contains(where: hasSpoiler)
        case .list(_, _, let items): items.contains { $0.blocks.contains(where: hasSpoiler) }
        case .code: false
        }
    }

    private static func hasSpoiler(_ inline: Markup.Inline) -> Bool {
        switch inline {
        case .spoiler: true
        case .bold(let inner), .italic(let inner), .underline(let inner), .strike(let inner), .link(let inner, _):
            inner.contains(where: hasSpoiler)
        default: false
        }
    }
}

enum ComposerMode: Equatable {
    case writing
    case replying(Message, ping: Bool)
    case editing(Message)

    var isEditing: Bool {
        if case .editing = self { return true }
        return false
    }
}

enum ComposerStatus: Equatable {
    case none
    case reconnecting
    case notice(String)
    case typing([String])
}
