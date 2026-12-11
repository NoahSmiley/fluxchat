import FluxChat
import FluxProtocol
import SwiftUI
import UIKit

/// A message's row model, worked out from the store: who wrote it (by the name the community
/// shows), its parsed text, its files, embeds, pin and poll, and the card of the thread it started.
@MainActor
struct RowBuilder {
    let chat: ChatStore
    let session: Session
    let cache: ParseCache
    let emoji: [String: UIImage]
    let width: CGFloat
    /// The context every row of this pass is read with, made once.
    let pass: ParseCache.Pass

    init(chat: ChatStore, session: Session, cache: ParseCache, emoji: [String: UIImage], width: CGFloat) {
        self.chat = chat
        self.session = session
        self.cache = cache
        self.emoji = emoji
        self.width = width
        pass = cache.pass(chat.markupContext, me: chat.name(of: chat.me.id))
    }

    func model(_ message: Message, head: Bool, afterDivider: Bool, reactions: [ReactionGroup]) -> MessageRowModel {
        let context = pass.context
        let me = pass.me
        let parsed = cache.parsed(message, in: pass)
        let time = Timestamp.parse(message.createdAt).map { Timeline.clock($0) } ?? ""
        let replyAuthor = parsed.reply.flatMap { reply in chat.members.values.first { $0.username == reply.author } }
        // The row's gutter: the text column on the left, the edge on the right.
        let media = RowMedia(api: session.api, previews: session.previews, width: max(200, width - Metrics.textColumn - Metrics.edge))
        let own = message.senderId == chat.me.id
        var model = MessageRowModel(
            message: message,
            head: head,
            afterDivider: afterDivider,
            author: chat.displayName(of: message.senderId),
            avatar: chat.image(of: message.senderId),
            time: time,
            reactions: reactions,
            me: chat.me.id,
            files: message.attachments.map { AttachmentFile(attachment: $0, url: session.api.fileURL($0)) },
            parsed: parsed,
            replyAvatar: replyAuthor?.image,
            body: BodyContext(me: me, emoji: emoji, markup: context),
            // Not one for a link a spoiler hides.
            embeds: message.embeds?.filter { parsed.visibleLinks.contains($0.url) }.compactMap(EmbedLayout.layout),
            media: media,
            sticker: parsed.sticker.flatMap { chat.stickers[$0] }.map { sticker in
                StickerArt(name: sticker.name, url: session.api.baseURL.appending(path: "api/files/\(sticker.attachmentId)/\(sticker.filename)"),
                           width: sticker.width, height: sticker.height)
            },
            forwardFiles: (message.forward?.attachments ?? []).map {
                AttachmentFile(attachment: $0.attachment, url: session.api.fileURL($0.attachment))
            },
            forwardSource: message.forward.map { forwardSource($0, forwarder: chat.displayName(of: message.senderId)) } ?? "",
            thread: chat.thread(startedBy: message).map { card($0, starter: message) }
        )
        model.replyAuthorName = parsed.reply.map { chat.displayName(username: $0.author) }
        model.pinnedBy = message.pinnedAt == nil ? nil : (message.pinnedBy.map { chat.displayName(of: $0) } ?? "an admin")
        // Your own @here or @everyone doesn't mention you.
        model.mentionsMe = parsed.mentionsMe && !own
        if let poll = message.poll {
            model.canEndPoll = (own || chat.isAdmin) && !PollText.isOver(poll)
            let voters = Set(poll.results?.flatMap(\.voterIds) ?? [])
            model.voterNames = Dictionary(voters.map { ($0, chat.displayName(of: $0)) }, uniquingKeysWith: { first, _ in first })
        }
        return model
    }

    private func card(_ thread: ChatThread, starter: Message) -> ThreadCardModel {
        let state = chat.readState(thread.id)
        let when: String? = thread.messageCount > 0 ? Timestamp.parse(thread.lastMessageAt).map { date in
            Calendar.current.isDateInToday(date) ? Timeline.clock(date) : Timeline.dayLabel(date)
        } : nil
        return ThreadCardModel(
            id: thread.id,
            name: thread.name == ThreadCardModel.defaultName(starter.content) ? nil : thread.name,
            fullName: thread.name,
            count: thread.messageCount,
            faces: thread.recentSenderIds.prefix(3).compactMap { id in
                chat.members[id].map { ThreadCardModel.Face(name: $0.displayName, image: $0.image) }
            },
            when: when,
            archived: thread.archived,
            unread: state.unread || state.mentions > 0
        )
    }

    /// "maya in general · Dec 7, 2026, 12:00 PM": who wrote a forwarded message, where and when
    /// (ForwardFrame.tsx); for one the reader can't see, the forwarder's word for it, "according
    /// to" them.
    private func forwardSource(_ forward: Forward, forwarder: String) -> String {
        let author = forward.told?.authorName ?? chat.displayName(of: forward.authorId)
        let place = forward.told.map { $0.place ?? "a direct message" } ?? chat.channel(forward.channelId).map { $0.name }
        // The desktop's formatShortDateTime: "Dec 3, 2026, 3:41 PM".
        let when = Timestamp.parse(forward.createdAt).map {
            "\($0.formatted(.dateTime.month(.abbreviated).day().year())), \($0.formatted(date: .omitted, time: .shortened))"
        }
        var source = author + (place.map { " in \($0)" } ?? "") + (when.map { " \u{00B7} \($0)" } ?? "")
        if forward.told != nil, forwarder != author { source += " \u{00B7} according to \(forwarder)" }
        return source
    }
}

/// Starting a thread from a channel's message, as the desktop's panel does: the message, the
/// thread's name (its start, unless you give one), and the composer for its first message. The
/// thread exists once that is sent.
struct NewThreadScreen: View {
    let starter: Message
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(Navigator.self) private var nav
    @State private var name = ""
    @State private var draft = ""
    /// Bumped when the saved draft is put back, so the caret goes to its end.
    @State private var filled = 0
    @State private var mode = ComposerMode.writing
    @State private var problem: String?
    @State private var starting = false
    @State private var cache = ParseCache()
    @State private var width: CGFloat = 0

    /// Its composer's draft key: the thread has no id yet.
    private var key: String { "new-thread-\(starter.id)" }

    var body: some View {
        let channel = chat.channel(starter.channelId)?.name ?? ""
        VStack(spacing: 0) {
            ChatHeader(title: "New thread", thread: (channel: channel, channelId: starter.channelId, archived: false))
                // Over the call bar, which slides in from under its edge and back under it.
                .background(Theme.bgPrimary.ignoresSafeArea(edges: .top))
                .zIndex(2)
            CallBar(call: session.call, edge: .top).zIndex(1)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    MessageRowView(model: starterModel, actions: MessageListActions())
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Thread name")
                            .type(.label)
                            .foregroundStyle(Theme.textMuted)
                        TextField("", text: $name, prompt: Text(ThreadCardModel.defaultName(starter.content)).foregroundStyle(Theme.textMuted))
                            .type(.md)
                            .foregroundStyle(Theme.textPrimary)
                            .tint(Theme.accent)
                            .submitLabel(.next)
                            .onChange(of: name) { _, value in if value.count > 100 { name = String(value.prefix(100)) } }
                            .padding(.horizontal, 12)
                            .frame(minHeight: 40)
                            .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgInput))
                            .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(problem == nil ? Theme.border : Theme.danger))
                            .accessibilityIdentifier("thread-name")
                        if let problem {
                            Text(problem).type(.sm).foregroundStyle(Theme.danger)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 16)
                    .padding(.bottom, 8)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
            Composer(
                placeholder: "Message the new thread",
                text: $draft,
                mode: $mode,
                status: problem.map { .notice($0) } ?? .none,
                author: { [chat] in chat.displayName(of: $0.senderId) },
                uploads: session.uploads(for: key),
                source: SuggestionSource(members: Array(chat.members.values), presence: chat.presence,
                                         customEmoji: chat.customEmojis, emojiImages: [:]),
                send: start,
                focusOnAppear: true,
                filled: filled
            )
        }
        .background(Theme.bgPrimary)
        .task {
            draft = session.drafts[key] ?? ""
            filled += 1
        }
        .onChange(of: draft) { _, text in session.drafts[key] = text }
    }

    /// The message, as it reads in the channel, without its actions or its card.
    private var starterModel: MessageRowModel {
        var model = RowBuilder(chat: chat, session: session, cache: cache, emoji: [:], width: width)
            .model(starter, head: true, afterDivider: true, reactions: chat.reactions(of: starter))
        model.interactive = false
        model.thread = nil
        return model
    }

    /// Starts the thread, then sends its first message in it, and opens it.
    private func start() -> Bool {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let uploads = session.uploads(for: key)
        guard !starting, !text.isEmpty || !uploads.isEmpty, uploads.isReady else { return false }
        starting = true
        problem = nil
        Task {
            defer { starting = false }
            do {
                let thread = try await chat.startThread(from: starter, name: name)
                // Subscribed first: the first message comes back here.
                await chat.open(thread.id)
                guard chat.send(text, to: thread.id, attachmentIds: uploads.uploadedIds) else {
                    problem = "Couldn't send. Check your connection and try again."
                    return
                }
                uploads.clear()
                draft = ""
                session.drafts[key] = nil
                nav.replaceTop(with: thread.id)
            } catch {
                problem = (error as? APIError)?.message ?? "Couldn't start the thread. Try again."
            }
        }
        return false
    }
}

/// Each message's text worked out once: the list is rebuilt for every event, and a long history
/// would parse every message each time.
@MainActor
final class ParseCache {
    /// One for the app: a channel Home swaps back to finds its messages already worked out.
    static let shared = ParseCache()

    private var entries: [String: (content: String, key: Int, parsed: ParsedMessage)] = [:]

    /// What a pass over the messages reads them with, made once for the pass: making the context
    /// (every member's name, the emoji, the nicknames) and hashing it for each message took most
    /// of a channel's rebuild.
    struct Pass {
        let context: Markup.Context
        let me: String
        let key: Int
    }

    func pass(_ context: Markup.Context, me: String) -> Pass {
        var hasher = Hasher()
        hasher.combine(context)
        hasher.combine(me)
        return Pass(context: context, me: me, key: hasher.finalize())
    }

    func parsed(_ message: Message, _ context: Markup.Context, me: String) -> ParsedMessage {
        parsed(message, in: pass(context, me: me))
    }

    func parsed(_ message: Message, in pass: Pass) -> ParsedMessage {
        let context = pass.context
        let me = pass.me
        let key = pass.key
        if let entry = entries[message.id], entry.content == message.content, entry.key == key { return entry.parsed }
        let (reply, body) = Replies.parse(message.content, memberNames: context.memberNames)
        // Attachment-only messages carry a single space: no empty line for it.
        let blocks = body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? [] : Markdown.parse(body) { context.customEmoji.contains($0) }
        let visible = Content.visibleLinks(blocks)
        let parsed = ParsedMessage(
            reply: reply,
            blocks: blocks,
            emojiOnly: EmojiText.isEmojiOnly(body, customEmoji: context.customEmoji),
            mentionsMe: Replies.mentionsMe(message.content, username: me, memberNames: context.memberNames),
            links: Links.embedLinks(body).filter(visible.contains),
            visibleLinks: visible,
            sticker: Stickers.id(of: body),
            forwardBlocks: message.forward.map { Markdown.parse($0.content) { context.customEmoji.contains($0) } } ?? [],
            linkOnly: Links.isOnlyLink(body)
        )
        entries[message.id] = (message.content, key, parsed)
        return parsed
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
