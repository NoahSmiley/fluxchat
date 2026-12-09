import FluxChat
import FluxProtocol
import SwiftUI
import UIKit

/// A channel or a thread: the header, its history above the composer, newest at the bottom. A
/// thread opens with the message it started from at its top, as the desktop's panel does. The
/// header's name drops the channel menu over the chat; its faces open the people sheet.
struct ChatScreen: View {
    let channelId: String
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(Navigator.self) private var nav
    @State private var draft = ""
    @State private var mode = ComposerMode.writing
    /// What was being written before an edit took the field.
    @State private var savedDraft = ""
    @State private var acting: Message?
    @State private var deleting: Message?
    @State private var deleteAfterSheet: Message?
    /// The message to react to from the whole picker, once the actions sheet has gone.
    @State private var reactAfterSheet: Message?
    @State private var reacting: Message?
    @State private var cache = ParseCache()
    @State private var emojiImages: [String: UIImage] = [:]
    /// The list's width: pictures and cards fit the text column inside it.
    @State private var listWidth: CGFloat = 0
    @State private var viewing: Viewing?
    /// A file being fetched to open, by name.
    @State private var opening: String?
    /// A thread's own description and the message it started from, from the server (a thread
    /// opened from a notification may be one this phone hasn't listed).
    @State private var fetchedThread: ChatThread?
    @State private var starter: Message??
    /// The channel menu, dropped from the header's name.
    @State private var switching = false
    @State private var showingPeople = false

    private var thread: ChatThread? { chat.thread(channelId) ?? fetchedThread }
    private var isThread: Bool { chat.channel(channelId) == nil && (thread != nil || PushCenter.shared.placeNames[channelId] != nil) }

    var body: some View {
        // A thread opened from a notification may not be listed yet: the notification named it.
        let name = chat.placeName(channelId) ?? fetchedThread?.name ?? PushCenter.shared.placeNames[channelId] ?? ""
        let history = chat.histories[channelId]
        let rows = rows(history, channelName: name)
        VStack(spacing: 0) {
            ChatHeader(title: name, thread: thread.map { thread in
                (channel: chat.channel(thread.parentChannelId)?.name ?? "", channelId: thread.parentChannelId, archived: thread.archived)
            }, menuOpen: switching, openMenu: { setSwitching(!switching) }, openPeople: {
                setSwitching(false)
                showingPeople = true
            })
            // The call you're in, under the header.
            CallBar(call: session.call, edge: .top)
            ZStack(alignment: .top) {
            VStack(spacing: 0) {
            ZStack {
                MessageList(rows: rows, actions: actions)
                    .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { listWidth = $0 }
                if history?.messages.isEmpty ?? true, !isThread {
                    switch history?.firstPage {
                    case .failed(let message)?:
                        VStack(spacing: 12) {
                            Text(message)
                                .type(.md)
                                .foregroundStyle(Theme.textSecondary)
                            Button("Retry") { Task { await chat.loadNewest(channelId) } }
                                .buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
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
                uploads: session.uploads(for: channelId),
                source: SuggestionSource(members: Array(chat.members.values), presence: chat.presence,
                                         customEmoji: chat.customEmojis, emojiImages: emojiImages),
                send: send,
                focusOnAppear: nav.focusComposer
            )
            }
            if switching {
                Theme.scrim
                    .ignoresSafeArea(edges: .bottom)
                    .onTapGesture { setSwitching(false) }
                    .transition(.opacity)
                    .accessibilityHidden(true)
                ChannelSwitcher(current: channelId) { setSwitching(false) }
                    .padding(.top, 6)
                    .padding(.bottom, 24)
                    .transition(.opacity.combined(with: .offset(y: -8)))
            }
            }
        }
        .background(Theme.bgPrimary)
        .sheet(isPresented: $showingPeople) { PeopleSheet() }
        .overlay(alignment: .top) {
            if let opening {
                OpeningPill(name: opening)
                    .padding(.top, Theme.headerHeight + 8)
                    .transition(.opacity)
            }
        }
        .fullScreenCover(item: $viewing) { viewing in
            if case let .image(url, title) = viewing {
                ImageViewer(url: url, title: title)
            }
        }
        .task(id: channelId) {
            draft = session.drafts[channelId] ?? ""
            nav.focusComposer = false
            await chat.open(channelId)
        }
        .task(id: channelId) { await loadThread() }
        .task(id: chat.customEmojis.count) { await loadEmojiImages() }
        .onDisappear {
            session.drafts[channelId] = mode.isEditing ? savedDraft : draft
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
        #if DEBUG
        // For looking at screens: the channel menu (`-FluxMenu YES`) or the people sheet
        // (`-FluxPeople YES`), once.
        .task {
            guard !Self.openedDebugPanel else { return }
            Self.openedDebugPanel = true
            try? await Task.sleep(for: .milliseconds(600))
            if UserDefaults.standard.bool(forKey: "FluxMenu") { setSwitching(true) }
            if UserDefaults.standard.bool(forKey: "FluxPeople") { showingPeople = true }
        }
        // For looking at screens: `-FluxActionsFor <words>` opens a message's actions once it's in.
        .onChange(of: history?.messages.count ?? 0) {
            guard acting == nil, !Self.openedActions, let words = UserDefaults.standard.string(forKey: "FluxActionsFor"),
                  let message = history?.messages.last(where: { $0.content.contains(words) }) else { return }
            Self.openedActions = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { acting = message }
        }
        #endif
        .sheet(item: $acting, onDismiss: {
            // Asked only once the sheet has gone: an alert raised while it is still leaving has
            // nothing to present from, and its buttons do nothing.
            if let message = deleteAfterSheet {
                deleteAfterSheet = nil
                deleting = message
            }
            if let message = reactAfterSheet {
                reactAfterSheet = nil
                reacting = message
            }
        }) { message in
            MessageActions(
                message: message,
                mine: message.senderId == chat.me.id,
                inChannel: !isThread,
                quick: quickReactions,
                chosen: Set(chat.reactions(of: message).filter { $0.userIds.contains(chat.me.id) }.map(\.emoji)),
                react: { chat.toggleReaction($0, on: message) },
                reply: {
                    if isThread {
                        mode = .replying(message, ping: true)
                    } else {
                        session.drafts[channelId] = draft
                        nav.replyInThread(to: message, thread: chat.thread(startedBy: message))
                    }
                },
                edit: {
                    savedDraft = draft
                    draft = Replies.parse(message.content, memberNames: chat.memberNames).body
                    mode = .editing(message)
                },
                delete: { deleteAfterSheet = message },
                more: { reactAfterSheet = message }
            )
        }
        .sheet(item: $reacting) { message in
            EmojiPicker(custom: chat.customEmojis, images: emojiImages) { emoji in chat.toggleReaction(emoji, on: message) }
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

    #if DEBUG
    @MainActor private static var openedActions = false
    @MainActor private static var openedDebugPanel = false
    #endif

    /// Drops the channel menu or takes it back up; the keyboard goes while it is down.
    private func setSwitching(_ open: Bool) {
        if open {
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        }
        withAnimation(.easeOut(duration: 0.16)) { switching = open }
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
        let uploads = session.uploads(for: channelId)
        switch mode {
        case .writing:
            guard uploads.isReady, chat.send(draft, to: channelId, attachmentIds: uploads.uploadedIds) else { return false }
            uploads.clear()
        case let .replying(original, ping):
            guard uploads.isReady, chat.reply(draft, to: original, ping: ping, attachmentIds: uploads.uploadedIds) else { return false }
            uploads.clear()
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
        session.drafts[channelId] = nil
        chat.stopTyping(in: channelId)
        return true
    }

    private var actions: MessageListActions {
        MessageListActions(
            reachedOldest: { [chat, channelId] in Task { await chat.loadOlder(channelId) } },
            openActions: { acting = $0 },
            toggleReaction: { [chat] emoji, message in chat.toggleReaction(emoji, on: message) },
            view: { viewing in
                switch viewing {
                case .image: self.viewing = viewing
                case .video(let url): Presenter.play(url)
                }
            },
            openFile: { file in open(file) },
            vote: { [chat] answers, message in chat.vote(answers, in: message) },
            openThread: { [nav] id in nav.push(id) }
        )
    }

    /// The person's favorites first, then a few everyone reaches for.
    private var quickReactions: [String] {
        var seen = Set<String>()
        return (chat.favoriteEmoji + ["👍", "❤️", "😂", "😮", "😢", "🔥"])
            .filter { seen.insert($0).inserted }
            // Five, then the whole picker: what fits across the sheet.
            .prefix(5)
            .map { $0 }
    }

    /// A file from a message, fetched once and shown in Quick Look.
    private func open(_ file: AttachmentFile) {
        guard opening == nil else { return }
        withAnimation(.easeOut(duration: 0.15)) { opening = file.attachment.filename }
        Task {
            defer { withAnimation(.easeOut(duration: 0.15)) { opening = nil } }
            guard let local = try? await FileDownloads.fetch(file) else {
                chat.report("Couldn't open \(file.attachment.filename).")
                return
            }
            Presenter.preview(local)
        }
    }

    private func loadEmojiImages() async {
        for emoji in chat.customEmojis where emojiImages[emoji.name] == nil {
            let url = session.api.baseURL.appending(path: "api/files/\(emoji.attachmentId)/\(emoji.filename)")
            if let image = await ImageStore.shared.load(url) { emojiImages[emoji.name] = image }
        }
    }

    /// A thread's description and starter: from its channel's history when it is loaded, else asked.
    private func loadThread() async {
        guard chat.channel(channelId) == nil else { return }
        if let known = chat.thread(channelId), let id = known.starterMessageId,
           let found = chat.histories[known.parentChannelId]?.messages.first(where: { $0.id == id }) {
            starter = .some(found)
            return
        }
        guard let answer = try? await session.api.thread(id: channelId) else { return }
        fetchedThread = answer.thread
        starter = .some(answer.starter)
    }

    private var builder: RowBuilder {
        RowBuilder(chat: chat, session: session, cache: cache, emoji: emojiImages, width: listWidth)
    }

    /// The list's rows, newest first: it is drawn upside down, so it starts at the bottom and
    /// older pages land above without moving what is on screen.
    private func rows(_ history: ChannelHistory?, channelName: String) -> [ChatRow] {
        guard let history else { return [] }
        let builder = builder
        var rows: [ChatRow] = []
        rows.reserveCapacity(history.messages.count + 8)
        var afterDivider = false
        let me = chat.name(of: chat.me.id)
        let items = Timeline.items(history.messages, forceHead: { cache.parsed($0, chat.markupContext, me: me).reply != nil })
        for item in items {
            switch item.kind {
            case .day(let label):
                rows.append(ChatRow(id: item.id, kind: .day(label)))
                afterDivider = true
            case let .message(message, head):
                var model = builder.model(message, head: head, afterDivider: afterDivider, reactions: history.reactions[message.id] ?? [])
                model.highlighted = acting?.id == message.id
                rows.append(ChatRow(id: message.id, kind: .message(model)))
                afterDivider = false
            }
        }
        rows.reverse()
        if history.loadingOlder {
            rows.append(ChatRow(id: "older", kind: .loadingOlder))
        } else if history.olderFailed {
            rows.append(ChatRow(id: "older", kind: .olderFailed))
        } else if !history.hasMore, history.firstPage == .loaded {
            if isThread {
                // A thread begins with the message it started from, as it reads in the channel.
                if let starter {
                    var model = starter.map { builder.model($0, head: true, afterDivider: true, reactions: chat.reactions(of: $0)) }
                    model?.thread = nil
                    model?.interactive = false
                    rows.append(ChatRow(id: "starter", kind: .starter(model)))
                }
            } else {
                // Said once the server has said there is nothing older.
                rows.append(ChatRow(id: "start", kind: .start(channelName)))
            }
        }
        return rows
    }
}

/// A message's row model, worked out from the store: who wrote it, its parsed text, its files,
/// embeds and the card of the thread it started.
@MainActor
struct RowBuilder {
    let chat: ChatStore
    let session: Session
    let cache: ParseCache
    let emoji: [String: UIImage]
    let width: CGFloat

    func model(_ message: Message, head: Bool, afterDivider: Bool, reactions: [ReactionGroup]) -> MessageRowModel {
        let context = chat.markupContext
        let me = chat.name(of: chat.me.id)
        let parsed = cache.parsed(message, context, me: me)
        let time = Timestamp.parse(message.createdAt).map { Timeline.clock($0) } ?? ""
        let replyAuthor = parsed.reply.flatMap { reply in chat.members.values.first { $0.username == reply.author } }
        // The row's gutter: the text column on the left, the edge on the right.
        let media = RowMedia(api: session.api, previews: session.previews, width: max(200, width - Metrics.textColumn - Metrics.edge))
        return MessageRowModel(
            message: message,
            head: head,
            afterDivider: afterDivider,
            author: chat.name(of: message.senderId),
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
            forwardSource: message.forward.map { forwardSource($0, forwarder: chat.name(of: message.senderId)) } ?? "",
            thread: chat.thread(startedBy: message).map { card($0, starter: message) }
        )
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
                chat.members[id].map { ThreadCardModel.Face(name: $0.username, image: $0.image) }
            },
            when: when,
            archived: thread.archived,
            unread: state.unread || state.mentions > 0
        )
    }

    /// "maya in #general · Dec 7, 12:00 PM": who wrote a forwarded message, where and when; for one
    /// the reader can't see, the forwarder's word for it, "according to" them.
    private func forwardSource(_ forward: Forward, forwarder: String) -> String {
        let author = forward.told?.authorName ?? chat.name(of: forward.authorId)
        let place = forward.told.map { $0.place ?? "a direct message" } ?? chat.channel(forward.channelId).map { "#\($0.name)" }
        let when = Timestamp.parse(forward.createdAt).map { $0.formatted(date: .abbreviated, time: .shortened) }
        var source = author + (place.map { " in \($0)" } ?? "") + (when.map { " \u{00B7} \($0)" } ?? "")
        if forward.told != nil, forwarder != author { source += " \u{00B7} according to \(forwarder)" }
        return source
    }
}

/// "Opening plan.pdf", over the list while a file is fetched.
private struct OpeningPill: View {
    let name: String

    var body: some View {
        HStack(spacing: 8) {
            ProgressView().controlSize(.small).tint(Theme.textSecondary)
            Text("Opening \(name)")
                .type(.sm, .medium)
                .foregroundStyle(Theme.textPrimary)
                .lineLimit(1)
                .truncationMode(.middle)
        }
        .padding(.horizontal, 14)
        .frame(height: 36)
        .background(Capsule().fill(Theme.bgTertiary))
        .overlay(Capsule().strokeBorder(Theme.border))
        .padding(.horizontal, 32)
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
    @State private var mode = ComposerMode.writing
    @State private var problem: String?
    @State private var starting = false
    @State private var cache = ParseCache()
    @State private var width: CGFloat = 0

    var body: some View {
        let channel = chat.channel(starter.channelId)?.name ?? ""
        VStack(spacing: 0) {
            ChatHeader(title: "New thread", thread: (channel: channel, channelId: starter.channelId, archived: false))
            CallBar(call: session.call, edge: .top)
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
                            .padding(.horizontal, 12)
                            .frame(height: 40)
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
                author: { [chat] in chat.name(of: $0.senderId) },
                uploads: session.uploads(for: "new-thread-\(starter.id)"),
                source: SuggestionSource(members: Array(chat.members.values), presence: chat.presence,
                                         customEmoji: chat.customEmojis, emojiImages: [:]),
                send: start,
                focusOnAppear: true
            )
        }
        .background(Theme.bgPrimary)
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
        let uploads = session.uploads(for: "new-thread-\(starter.id)")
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
    private var entries: [String: (content: String, key: Int, parsed: ParsedMessage)] = [:]

    func parsed(_ message: Message, _ context: Markup.Context, me: String) -> ParsedMessage {
        var hasher = Hasher()
        hasher.combine(context)
        hasher.combine(me)
        let key = hasher.finalize()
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
